//! Registration of the native messaging host for the current user.
#![allow(clippy::print_stdout, reason = "these commands talk to a person in a terminal")]

use std::path::{Path, PathBuf};
use std::{fs, io};

use remote_lisek_host::{Client, Instances};
use remote_lisek_protocol::{EXTENSION_ID, HOST_NAME, Hello};
use serde_json::{Value, json};

use crate::{AnyError, VERSION, paths};

const PROGRAM: &str = if cfg!(windows) { "remote-lisek.exe" } else { "remote-lisek" };

fn installed_program() -> io::Result<PathBuf> {
    Ok(paths::data_dir()?.join("bin").join(PROGRAM))
}

pub(crate) fn install() -> Result<(), AnyError> {
    paths::private_data_dir()?;
    let program = installed_program()?;
    let current = std::env::current_exe()?;
    if !same_file(&current, &program) {
        replace(&current, &program)?;
    }
    let manifest = registration::manifest_path()?;
    if let Some(dir) = manifest.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(&manifest, serde_json::to_string_pretty(&host_manifest(&program))?)?;
    registration::add(&manifest)?;
    println!("Installed: {}", program.display());
    println!("Next steps:");
    println!("  1. Install the Remote Lisek extension in Firefox and turn it on with its toolbar button.");
    println!("  2. Register the MCP server, for example in Claude Code:");
    println!("     claude mcp add --scope user firefox -- \"{}\" mcp", program.display());
    println!("  Optional, a separate browser for testing:");
    println!("     claude mcp add --scope user firefox-bidi -- \"{}\" mcp --engine bidi", program.display());
    Ok(())
}

pub(crate) fn uninstall() -> Result<(), AnyError> {
    registration::remove()?;
    missing_is_fine(fs::remove_file(registration::manifest_path()?))?;
    let program = installed_program()?;
    println!("Removed the registration in Firefox.");
    if same_file(&std::env::current_exe()?, &program) || missing_is_fine(fs::remove_file(&program)).is_err() {
        println!("Delete the program yourself when it is no longer running: {}", program.display());
    }
    remove_replaced(&program);
    println!("Settings and browser profiles remain in {}", paths::data_dir()?.display());
    Ok(())
}

pub(crate) async fn doctor() -> Result<(), AnyError> {
    let mut healthy = true;
    let mut check = |name: &str, problem: Option<String>| {
        healthy &= problem.is_none();
        match problem {
            None => println!("[ok]   {name}"),
            Some(problem) => println!("[fail] {name}: {problem}"),
        }
    };
    let manifest = registration::registered();
    check("registered in Firefox", manifest.is_none().then(|| "run `remote-lisek install`".into()));
    if let Some(path) = manifest {
        let program = fs::read(&path)
            .ok()
            .and_then(|json| serde_json::from_slice::<Value>(&json).ok())
            .and_then(|manifest| manifest.get("path")?.as_str().map(PathBuf::from));
        let missing = !program.is_some_and(|program| program.is_file());
        check("program present", missing.then(|| "the registered file is missing; run `remote-lisek install`".into()));
    }
    let data_dir = paths::data_dir()?;
    let hello = Hello { client: "remote-lisek doctor".into(), version: VERSION.into() };
    let connection = Client::connect(&data_dir, &hello).await;
    let hint = "start Firefox, install the extension and turn it on with its toolbar button";
    check("extension connected", connection.is_err().then(|| hint.into()));
    if let Some((_, instance)) = Instances::new(&data_dir).list().first()
        && instance.version != VERSION
    {
        check("same version", Some(format!("Firefox uses {}, this is {VERSION}; restart Firefox", instance.version)));
    }
    if healthy { Ok(()) } else { Err("some checks have failed".into()) }
}

fn host_manifest(program: &Path) -> Value {
    json!({
        "name": HOST_NAME,
        "description": "Remote Lisek: control of Firefox for AI assistants",
        "path": program,
        "type": "stdio",
        "allowed_extensions": [EXTENSION_ID],
    })
}

/// Replaces the installed program, also while Firefox is running it.
fn replace(source: &Path, target: &Path) -> io::Result<()> {
    if let Some(dir) = target.parent() {
        fs::create_dir_all(dir)?;
    }
    let previous = target.with_extension("old");
    // Fails while an earlier version is still running; the rename below then reports it.
    missing_is_fine(fs::remove_file(&previous))
        .or_else(|_| missing_is_fine(fs::rename(&previous, unique(&previous))))?;
    missing_is_fine(fs::rename(target, &previous))?;
    fs::copy(source, target)?;
    Ok(())
}

/// Deletes earlier versions of the program. Those still running stay.
fn remove_replaced(program: &Path) {
    let Some(dir) = program.parent() else { return };
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|extension| extension == "old") {
            drop(fs::remove_file(path));
        }
    }
    // Fails when something is left inside, which is then kept.
    drop(fs::remove_dir(dir));
}

fn unique(path: &Path) -> PathBuf {
    path.with_extension(format!("{}.old", std::process::id()))
}

fn same_file(a: &Path, b: &Path) -> bool {
    matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

fn missing_is_fine(result: io::Result<()>) -> io::Result<()> {
    result.or_else(|error| if error.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(error) })
}

#[cfg(windows)]
mod registration {
    use super::{HOST_NAME, PathBuf, io, missing_is_fine, paths};
    use std::path::Path;
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    fn key() -> String {
        format!(r"Software\Mozilla\NativeMessagingHosts\{HOST_NAME}")
    }

    pub(super) fn manifest_path() -> io::Result<PathBuf> {
        Ok(paths::data_dir()?.join(format!("{HOST_NAME}.json")))
    }

    pub(super) fn add(manifest: &Path) -> io::Result<()> {
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(key())?;
        key.set_value("", &manifest.as_os_str())
    }

    pub(super) fn remove() -> io::Result<()> {
        missing_is_fine(RegKey::predef(HKEY_CURRENT_USER).delete_subkey(key()))
    }

    pub(super) fn registered() -> Option<PathBuf> {
        let value: String = RegKey::predef(HKEY_CURRENT_USER).open_subkey(key()).ok()?.get_value("").ok()?;
        Some(value.into())
    }
}

#[cfg(not(windows))]
mod registration {
    use super::{HOST_NAME, PathBuf, io, paths};
    use std::path::Path;

    /// Firefox reads the manifest from a fixed directory.
    pub(super) fn manifest_path() -> io::Result<PathBuf> {
        let home = paths::variable("HOME").ok_or(io::ErrorKind::NotFound)?;
        let dir = if cfg!(target_os = "macos") {
            "Library/Application Support/Mozilla/NativeMessagingHosts"
        } else {
            ".mozilla/native-messaging-hosts"
        };
        Ok(home.join(dir).join(format!("{HOST_NAME}.json")))
    }

    #[expect(clippy::unnecessary_wraps, reason = "the signature is shared with the Windows variant")]
    pub(super) fn add(_: &Path) -> io::Result<()> {
        Ok(())
    }

    #[expect(clippy::unnecessary_wraps, reason = "the signature is shared with the Windows variant")]
    pub(super) fn remove() -> io::Result<()> {
        Ok(())
    }

    pub(super) fn registered() -> Option<PathBuf> {
        manifest_path().ok().filter(|path| path.is_file())
    }
}
