//! Connection of an MCP server to a running host.

use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use remote_lisek_protocol::{EngineError, ErrorCode, Hello, MAX_COMMAND, MAX_REPLY, Output, Reply, frame};
use serde::Serialize;
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, oneshot};

use crate::instances::Instances;
use crate::socket;

/// Longest wait for an answer. The extension reports its own timeouts earlier.
const PATIENCE: Duration = Duration::from_secs(180);

type Waiting = Arc<Mutex<Option<HashMap<u64, oneshot::Sender<Reply>>>>>;

/// Multiplexes requests of one MCP session over one connection.
pub struct Client {
    requests: mpsc::Sender<Vec<u8>>,
    /// `None` once the connection is lost.
    waiting: Waiting,
    next: AtomicU64,
}

#[derive(Serialize)]
struct Request<'a, T> {
    id: u64,
    #[serde(flatten)]
    body: &'a T,
}

impl Client {
    /// Connects to the most recently started browser.
    ///
    /// Descriptions of hosts that no longer exist are removed.
    pub async fn connect(data_dir: &Path, hello: &Hello) -> io::Result<Self> {
        let hello = frame(&serde_json::to_vec(hello)?, MAX_COMMAND).map_err(io::Error::other)?;
        for (path, instance) in Instances::new(data_dir).list() {
            match socket::connect(&instance.socket).await {
                Ok(stream) => return Self::start(stream, hello).await,
                Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => {
                    // Another client may have removed the same file already.
                    drop(std::fs::remove_file(path));
                }
                Err(error) => return Err(error),
            }
        }
        Err(io::ErrorKind::NotFound.into())
    }

    async fn start(stream: interprocess::local_socket::tokio::Stream, hello: Vec<u8>) -> io::Result<Self> {
        (&stream).write_all(&hello).await?;
        let (requests, mut queue) = mpsc::channel::<Vec<u8>>(32);
        let waiting: Waiting = Arc::new(Mutex::new(Some(HashMap::new())));
        let pending = waiting.clone();
        tokio::spawn(async move {
            let (mut reader, mut writer) = (&stream, &stream);
            let outbound = async {
                while let Some(request) = queue.recv().await {
                    if writer.write_all(&request).await.is_err() {
                        break;
                    }
                }
            };
            let inbound = async {
                while let Ok(Some(message)) = socket::read_message(&mut reader, MAX_REPLY).await {
                    let Ok(reply) = serde_json::from_slice::<Reply>(&message) else { continue };
                    let mut waiting = pending.lock().unwrap_or_else(PoisonError::into_inner);
                    if let Some(receiver) = waiting.as_mut().and_then(|w| w.remove(&reply.id)) {
                        // The caller may have been cancelled in the meantime.
                        drop(receiver.send(reply));
                    }
                }
            };
            tokio::select! {
                () = outbound => {}
                () = inbound => {}
            }
            // Dropping the senders wakes every caller.
            pending.lock().unwrap_or_else(PoisonError::into_inner).take();
        });
        Ok(Self { requests, waiting, next: AtomicU64::new(1) })
    }

    pub fn is_connected(&self) -> bool {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner).is_some()
    }

    /// Sends a request and waits for its answer. It is never repeated.
    pub async fn call(&self, body: &impl Serialize) -> Result<Output, EngineError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let invalid = |error: &dyn std::fmt::Display| EngineError::new(ErrorCode::Invalid, error.to_string());
        let json = serde_json::to_vec(&Request { id, body }).map_err(|e| invalid(&e))?;
        let message = frame(&json, MAX_COMMAND).map_err(|e| invalid(&e))?;
        let lost = || EngineError::new(ErrorCode::Unavailable, "the connection to Firefox is closed");
        let (sender, receiver) = oneshot::channel();
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner).as_mut().ok_or_else(lost)?.insert(id, sender);
        let _forget = Forget { waiting: &self.waiting, id };
        self.requests.send(message).await.map_err(|_| lost())?;
        match tokio::time::timeout(PATIENCE, receiver).await {
            Ok(Ok(reply)) => reply.into_result(),
            Ok(Err(_)) => Err(unknown("The connection to Firefox was lost")),
            Err(_) => Err(unknown("Firefox did not answer in time")),
        }
    }
}

fn unknown(cause: &str) -> EngineError {
    let message = format!("{cause}. The action may have been performed: check the page before repeating it.");
    EngineError::new(ErrorCode::OutcomeUnknown, message)
}

/// Removes an entry also when the caller is cancelled.
struct Forget<'a> {
    waiting: &'a Waiting,
    id: u64,
}

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        if let Some(waiting) = self.waiting.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
            waiting.remove(&self.id);
        }
    }
}
