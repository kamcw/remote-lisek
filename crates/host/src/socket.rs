//! Local socket available only to the current user.

use std::io;
use std::path::Path;

use interprocess::local_socket::tokio::{Listener, Stream, prelude::*};
use interprocess::local_socket::{GenericFilePath, ListenerOptions, Name};
use remote_lisek_protocol::frame_len;
use tokio::io::{AsyncRead, AsyncReadExt};

/// Returns an unpredictable socket name.
pub(crate) fn random_name(data_dir: &Path) -> String {
    let id = uuid::Uuid::new_v4().simple();
    if cfg!(windows) {
        format!(r"\\.\pipe\remote-lisek-{id}")
    } else {
        data_dir.join("instances").join(format!("{id}.sock")).to_string_lossy().into_owned()
    }
}

fn name(socket: &str) -> io::Result<Name<'_>> {
    socket.to_fs_name::<GenericFilePath>()
}

pub(crate) fn listen(socket: &str) -> io::Result<Listener> {
    restricted(ListenerOptions::new().name(name(socket)?))?.create_tokio()
}

pub(crate) async fn connect(socket: &str) -> io::Result<Stream> {
    Stream::connect(name(socket)?).await
}

/// Grants access to the owner of the pipe and to nobody else.
#[cfg(windows)]
fn restricted(options: ListenerOptions<'_>) -> io::Result<ListenerOptions<'_>> {
    use interprocess::os::windows::local_socket::ListenerOptionsExt;
    use interprocess::os::windows::security_descriptor::SecurityDescriptor;
    let descriptor = SecurityDescriptor::deserialize(widestring::u16cstr!("D:P(A;;GA;;;OW)"))?;
    Ok(options.security_descriptor(descriptor))
}

/// The parent directory is readable only by its owner.
#[cfg(not(windows))]
#[expect(clippy::unnecessary_wraps, reason = "the signature is shared with the Windows variant")]
fn restricted(options: ListenerOptions<'_>) -> io::Result<ListenerOptions<'_>> {
    Ok(options)
}

/// Reads one message. `None` means that the other side has closed the stream.
///
/// The future must not be dropped halfway, because a partially read message is lost.
pub(crate) async fn read_message(stream: &mut (impl AsyncRead + Unpin), limit: usize) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0; 4];
    match stream.read_exact(&mut header).await {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let size = frame_len(header, limit).map_err(io::Error::other)?;
    let mut body = Vec::new();
    let read = stream.take(size as u64).read_to_end(&mut body).await?;
    if read == size { Ok(Some(body)) } else { Err(io::ErrorKind::UnexpectedEof.into()) }
}
