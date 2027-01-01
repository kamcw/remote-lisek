//! WebSocket connection to the remote interface of Firefox.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use remote_lisek_protocol::{EngineError, ErrorCode};
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use crate::state::State;

/// Longest wait for a command.
const PATIENCE: Duration = Duration::from_secs(60);

type Waiting = Arc<Mutex<Option<HashMap<u64, oneshot::Sender<Result<Value, EngineError>>>>>>;

/// Progress of a page, reduced to what the tools wait for.
#[derive(Debug, Clone)]
pub(crate) struct Progress {
    pub(crate) method: String,
    pub(crate) context: String,
}

pub(crate) struct Connection {
    commands: mpsc::Sender<Message>,
    waiting: Waiting,
    next: AtomicU64,
    progress: broadcast::Sender<Progress>,
    state: Arc<Mutex<State>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Error of a command which has been sent, but not answered.
fn unknown(cause: &str) -> EngineError {
    let message = format!("{cause}, so its outcome is unknown. Check the page before repeating it.");
    EngineError::new(ErrorCode::OutcomeUnknown, message)
}

impl Connection {
    pub(crate) async fn open(url: &str) -> Result<Self, EngineError> {
        let (socket, _) = tokio_tungstenite::connect_async(url)
            .await
            .map_err(|error| EngineError::new(ErrorCode::Unavailable, format!("connection to Firefox: {error}")))?;
        let (mut sink, mut stream) = socket.split();
        let (commands, mut queue) = mpsc::channel(32);
        let (progress, _) = broadcast::channel(256);
        let waiting: Waiting = Arc::new(Mutex::new(Some(HashMap::new())));
        let state = Arc::new(Mutex::new(State::default()));
        let (pending, events, shared) = (waiting.clone(), progress.clone(), state.clone());
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    command = queue.recv() => match command {
                        Some(command) => if sink.send(command).await.is_err() { break },
                        None => break,
                    },
                    message = stream.next() => match message {
                        Some(Ok(Message::Text(text))) => receive(&text, &pending, &events, &shared),
                        Some(Ok(_)) => {}
                        Some(Err(_)) | None => break,
                    },
                }
            }
            // Dropping the senders wakes every caller.
            lock(&pending).take();
        });
        Ok(Self { commands, waiting, next: AtomicU64::new(1), progress, state })
    }

    pub(crate) fn is_open(&self) -> bool {
        lock(&self.waiting).is_some()
    }

    /// Ends the connection, which Firefox awaits before it exits.
    pub(crate) async fn shut(&self) {
        // Fails only when the connection has ended already.
        drop(self.commands.send(Message::Close(None)).await);
    }

    pub(crate) fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    pub(crate) fn progress(&self) -> broadcast::Receiver<Progress> {
        self.progress.subscribe()
    }

    pub(crate) async fn call(&self, method: &str, params: Value) -> Result<Value, EngineError> {
        let closed =
            || EngineError::new(ErrorCode::Unavailable, "Firefox has been closed; the next call starts it again");
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        lock(&self.waiting).as_mut().ok_or_else(closed)?.insert(id, sender);
        let _forget = Forget { waiting: &self.waiting, id };
        let command = json!({ "id": id, "method": method, "params": params }).to_string();
        self.commands.send(Message::text(command)).await.map_err(|_| closed())?;
        match tokio::time::timeout(PATIENCE, receiver).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(unknown("Firefox was closed during the operation")),
            Err(_) => Err(unknown(&format!("Firefox did not finish {method} in time"))),
        }
    }
}

/// Removes an entry also when the caller is cancelled.
struct Forget<'a> {
    waiting: &'a Waiting,
    id: u64,
}

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        if let Some(waiting) = lock(self.waiting).as_mut() {
            waiting.remove(&self.id);
        }
    }
}

fn receive(text: &str, waiting: &Waiting, progress: &broadcast::Sender<Progress>, state: &Mutex<State>) {
    let Ok(mut message) = serde_json::from_str::<Value>(text) else { return };
    if let Some(id) = message.get("id").and_then(Value::as_u64) {
        let result = match message.get_mut("result") {
            Some(result) => Ok(result.take()),
            None => Err(error(&message)),
        };
        if let Some(sender) = lock(waiting).as_mut().and_then(|waiting| waiting.remove(&id)) {
            // The caller may have been cancelled in the meantime.
            drop(sender.send(result));
        }
        return;
    }
    let (Some(method), Some(params)) = (message.get("method").and_then(Value::as_str), message.get("params")) else {
        return;
    };
    lock(state).apply(method, params);
    if method.starts_with("browsingContext.")
        && let Some(context) = params.get("context").and_then(Value::as_str)
    {
        // Fails only when no tool is waiting.
        drop(progress.send(Progress { method: method.to_owned(), context: context.to_owned() }));
    }
}

fn error(message: &Value) -> EngineError {
    let field = |name| message.get(name).and_then(Value::as_str).unwrap_or_default();
    let code = match field("error") {
        "no such frame" | "no such node" | "no such element" => ErrorCode::Gone,
        "invalid argument" | "move target out of bounds" => ErrorCode::Invalid,
        _ => ErrorCode::Failed,
    };
    EngineError::new(code, format!("{}: {}", field("error"), field("message")))
}
