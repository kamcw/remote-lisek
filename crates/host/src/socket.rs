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

/// Tells whether a name read from a file has the form given by [`random_name`].
///
/// Any other name could lead to a foreign program or even to another computer.
pub(crate) fn is_own(socket: &str, data_dir: &Path) -> bool {
    let id = if cfg!(windows) {
        socket.strip_prefix(r"\\.\pipe\remote-lisek-")
    } else {
        let path = Path::new(socket);
        let inside = path.parent() == Some(&data_dir.join("instances"));
        path.file_name().and_then(|name| name.to_str()?.strip_suffix(".sock")).filter(|_| inside)
    };
    id.is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_own_sockets_are_recognised() {
        let dir = tempfile::tempdir().unwrap();
        let own = random_name(dir.path());
        assert!(is_own(&own, dir.path()));
        let id = "0123456789abcdef0123456789abcdef";
        for other in [
            format!(r"\\server\pipe\remote-lisek-{id}"),
            format!(r"\\.\pipe\other-{id}"),
            format!(r"\\.\pipe\remote-lisek-..\{id}"),
            format!("/tmp/{id}.sock"),
            String::new(),
        ] {
            assert!(!is_own(&other, dir.path()), "{other}");
        }
    }
}
