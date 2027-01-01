//! Locations used by the program.

use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::process::{Command, Stdio};
use std::{fs, io};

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

/// Creates the data directory and closes it to other accounts.
///
/// The directory holds the program itself, the folders allowed for uploading and
/// browser profiles. Inherited permissions are not enough, because other
/// software may have opened the parent directory to accounts of its own.
pub(crate) fn private_data_dir() -> io::Result<PathBuf> {
    let dir = data_dir()?;
    fs::create_dir_all(&dir)?;
    restrict(&dir)?;
    Ok(dir)
}

#[cfg(windows)]
fn restrict(dir: &Path) -> io::Result<()> {
    const SYSTEM: &str = "S-1-5-18";
    const ADMINISTRATORS: &str = "S-1-5-32-544";
    let tools = variable("SystemRoot").ok_or(io::ErrorKind::NotFound)?.join("System32");
    let run = |command: &mut Command| {
        let output = command.stdin(Stdio::null()).output()?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(io::Error::other(format!("permissions of {} cannot be set", dir.display())))
        }
    };
    let user = run(Command::new(tools.join("whoami.exe")).args(["/user", "/fo", "csv", "/nh"]))?;
    let user =
        user.trim().rsplit('"').nth(1).filter(|sid| sid.starts_with("S-1-")).ok_or(io::ErrorKind::InvalidData)?;
    let grants = [user, SYSTEM, ADMINISTRATORS].map(|sid| format!("*{sid}:(OI)(CI)F"));
    run(Command::new(tools.join("icacls.exe")).arg(dir).args(["/inheritance:r", "/grant:r"]).args(grants))?;
    Ok(())
}

#[cfg(unix)]
fn restrict(dir: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

pub(crate) fn variable(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
}
