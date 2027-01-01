//! Forwarding of messages between the browser and the connected sessions.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::Path;

use interprocess::local_socket::tokio::{Stream, prelude::*};
use remote_lisek_protocol::{Hello, MAX_COMMAND, MAX_REPLY, frame, frame_len};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::{self, Receiver, Sender};

use crate::instances::{Instance, Instances};
use crate::socket;

/// Messages waiting for a slow receiver.
const QUEUE: usize = 32;
/// Simultaneously connected MCP servers.
const MAX_SESSIONS: usize = 32;

/// Envelope sent to the extension.
#[derive(Serialize)]
struct ToBrowser<'a> {
    s: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    open: Option<&'a Hello>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    close: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    m: Option<&'a RawValue>,
}

/// Envelope received from the extension.
#[derive(Deserialize)]
struct FromBrowser<'a> {
    s: u32,
    #[serde(default)]
    close: bool,
    #[serde(borrow, default)]
    m: Option<&'a RawValue>,
}

enum Event {
    Opened { session: u32, hello: Hello, replies: Sender<Vec<u8>> },
    Message { session: u32, body: Vec<u8> },
    Closed { session: u32 },
}

/// Serves the browser until it closes the standard input.
pub async fn run(data_dir: &Path, version: &str) -> io::Result<()> {
    let instances = Instances::new(data_dir);
    let name = socket::random_name(data_dir);
    // The directory has to exist before the socket is created on Unix.
    let file =
        instances.publish(&Instance { socket: name.clone(), pid: std::process::id(), version: version.into() })?;
    let served = match socket::listen(&name) {
        Ok(listener) => serve(listener).await,
        Err(error) => Err(error),
    };
    std::fs::remove_file(file)
        .or_else(|error| if error.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(error) })?;
    served
}

async fn serve(listener: interprocess::local_socket::tokio::Listener) -> io::Result<()> {
    let mut browser = browser_input()?;
    let output = browser_output()?;
    let (events, mut incoming) = mpsc::channel(QUEUE);
    let mut sessions: HashMap<u32, Sender<Vec<u8>>> = HashMap::new();
    let mut next = 0_u32;
    loop {
        tokio::select! {
            message = browser.recv() => match message {
                Some(message) => route(&message, &mut sessions),
                None => return Ok(()),
            },
            event = incoming.recv() => {
                let Some(event) = event else { return Ok(()) };
                if let Some(message) = apply(event, &mut sessions)? && output.send(message).await.is_err() {
                    return Ok(());
                }
            }
            stream = listener.accept() => {
                let Ok(stream) = stream else { continue };
                next += 1;
                tokio::spawn(session(stream, next, events.clone()));
            }
        }
    }
}

/// Delivers a message of the extension to its session.
///
/// A session that does not keep up is dropped, so that it cannot delay others.
fn route(message: &[u8], sessions: &mut HashMap<u32, Sender<Vec<u8>>>) {
    let Ok(envelope) = serde_json::from_slice::<FromBrowser<'_>>(message) else { return };
    let delivered = match (envelope.close, envelope.m, sessions.get(&envelope.s)) {
        (false, Some(body), Some(replies)) => replies.try_send(body.get().as_bytes().to_vec()).is_ok(),
        _ => false,
    };
    if !delivered {
        sessions.remove(&envelope.s);
    }
}

/// Updates the sessions and returns the message for the extension, if any.
fn apply(event: Event, sessions: &mut HashMap<u32, Sender<Vec<u8>>>) -> io::Result<Option<Vec<u8>>> {
    let encode = |envelope: &ToBrowser<'_>| {
        frame(&serde_json::to_vec(envelope)?, MAX_COMMAND + 64).map(Some).map_err(io::Error::other)
    };
    match event {
        Event::Opened { session, hello, replies } => {
            if sessions.len() >= MAX_SESSIONS {
                return Ok(None);
            }
            sessions.insert(session, replies);
            encode(&ToBrowser { s: session, open: Some(&hello), close: false, m: None })
        }
        Event::Message { session, body } => {
            if !sessions.contains_key(&session) {
                return Ok(None);
            }
            // Parsing guarantees that a client cannot break out of the envelope.
            match serde_json::from_slice::<&RawValue>(&body) {
                Ok(body) => encode(&ToBrowser { s: session, open: None, close: false, m: Some(body) }),
                Err(_) => Ok(None),
            }
        }
        Event::Closed { session } => {
            sessions.remove(&session);
            encode(&ToBrowser { s: session, open: None, close: true, m: None })
        }
    }
}

/// Owns one connection. It ends when either side closes it.
async fn session(stream: Stream, session: u32, events: Sender<Event>) {
    let (mut reader, mut writer) = (&stream, &stream);
    let Ok(Some(hello)) = socket::read_message(&mut reader, 4096).await else { return };
    let Ok(hello) = serde_json::from_slice::<Hello>(&hello) else { return };
    let (replies, mut queue) = mpsc::channel::<Vec<u8>>(QUEUE);
    if events.send(Event::Opened { session, hello, replies }).await.is_err() {
        return;
    }
    let inbound = async {
        while let Ok(Some(body)) = socket::read_message(&mut reader, MAX_COMMAND).await {
            if events.send(Event::Message { session, body }).await.is_err() {
                break;
            }
        }
    };
    let outbound = async {
        while let Some(reply) = queue.recv().await {
            let Ok(message) = frame(&reply, MAX_REPLY) else { break };
            if writer.write_all(&message).await.is_err() {
                break;
            }
        }
    };
    tokio::select! {
        () = inbound => {}
        () = outbound => {}
    }
    // Fails only when the bridge itself has ended.
    drop(events.send(Event::Closed { session }).await);
}

/// Reads the standard input on its own thread, which blocks without a timer.
fn browser_input() -> io::Result<Receiver<Vec<u8>>> {
    let (sender, receiver) = mpsc::channel(QUEUE);
    std::thread::Builder::new().name("browser-input".into()).spawn(move || {
        let mut input = io::stdin().lock();
        while let Some(message) = read_blocking(&mut input) {
            if sender.blocking_send(message).is_err() {
                break;
            }
        }
    })?;
    Ok(receiver)
}

fn read_blocking(input: &mut impl Read) -> Option<Vec<u8>> {
    let mut header = [0; 4];
    input.read_exact(&mut header).ok()?;
    let size = frame_len(header, MAX_REPLY).ok()?;
    let mut body = Vec::new();
    let read = input.take(size as u64).read_to_end(&mut body).ok()?;
    (read == size).then_some(body)
}

fn browser_output() -> io::Result<Sender<Vec<u8>>> {
    let (sender, mut receiver) = mpsc::channel::<Vec<u8>>(QUEUE);
    std::thread::Builder::new().name("browser-output".into()).spawn(move || {
        let mut output = io::stdout().lock();
        while let Some(message) = receiver.blocking_recv() {
            if output.write_all(&message).and_then(|()| output.flush()).is_err() {
                break;
            }
        }
    })?;
    Ok(sender)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opened(session: u32, sessions: &mut HashMap<u32, Sender<Vec<u8>>>) -> Receiver<Vec<u8>> {
        let (replies, queue) = mpsc::channel(1);
        let hello = Hello { client: "test".into(), version: "1".into() };
        apply(Event::Opened { session, hello, replies }, sessions).unwrap().unwrap();
        queue
    }

    #[test]
    fn replies_with_equal_ids_reach_only_their_session() {
        let mut sessions = HashMap::new();
        let mut first = opened(1, &mut sessions);
        let mut second = opened(2, &mut sessions);
        route(br#"{"s":2,"m":{"id":1}}"#, &mut sessions);
        assert_eq!(second.try_recv().unwrap(), br#"{"id":1}"#);
        assert!(first.try_recv().is_err());
    }

    #[test]
    fn late_replies_of_a_closed_session_are_dropped() {
        let mut sessions = HashMap::new();
        let mut queue = opened(1, &mut sessions);
        apply(Event::Closed { session: 1 }, &mut sessions).unwrap();
        route(br#"{"s":1,"m":{"id":1}}"#, &mut sessions);
        assert!(queue.try_recv().is_err());
    }

    #[test]
    fn a_slow_session_is_dropped() {
        let mut sessions = HashMap::new();
        let _queue = opened(1, &mut sessions);
        route(br#"{"s":1,"m":{"id":1}}"#, &mut sessions);
        route(br#"{"s":1,"m":{"id":2}}"#, &mut sessions);
        assert!(sessions.is_empty());
    }

    #[test]
    fn a_client_cannot_forge_the_envelope() {
        let mut sessions = HashMap::new();
        let _queue = opened(1, &mut sessions);
        let body = br#"{"id":1},"s":2,"m":{}"#.to_vec();
        assert!(apply(Event::Message { session: 1, body }, &mut sessions).unwrap().is_none());
    }
}
