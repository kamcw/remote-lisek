//! Locations used by the program.

use std::io;
use std::path::PathBuf;

/// Returns the data directory of the current user.
///
/// `REMOTE_LISEK_HOME` replaces it, which keeps tests away from real data.
pub(crate) fn data_dir() -> io::Result<PathBuf> {
    if let Some(dir) = variable("REMOTE_LISEK_HOME") {
        return Ok(dir);
    }
    let dir = if cfg!(windows) {
        variable("LOCALAPPDATA").map(|dir| dir.join("Remote Lisek"))
    } else if cfg!(target_os = "macos") {
        variable("HOME").map(|dir| dir.join("Library/Application Support/Remote Lisek"))
    } else {
        variable("XDG_DATA_HOME")
            .or_else(|| variable("HOME").map(|dir| dir.join(".local/share")))
            .map(|dir| dir.join("remote-lisek"))
    };
    dir.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "the home directory is unknown"))
}

pub(crate) fn variable(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
}
