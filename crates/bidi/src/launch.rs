//! Start of Firefox with a profile of its own.

use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use remote_lisek_protocol::{EngineError, ErrorCode};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

use crate::failed;

const START: Duration = Duration::from_secs(45);
/// Browsers running at the same time, each with its own profile.
const MAX_PROFILES: u8 = 16;
const ANNOUNCEMENT: &str = "WebDriver BiDi listening on ";

/// Keeps the profile quiet, private and at a predictable scale.
const PREFERENCES: &str = r#"user_pref("app.normandy.enabled", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.homepage", "about:blank");
user_pref("browser.startup.page", 0);
user_pref("datareporting.healthreport.uploadEnabled", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("dom.ipc.processPrelaunch.enabled", false);
user_pref("general.smoothScroll", false);
user_pref("layout.css.devPixelsPerPx", "1.0");
user_pref("toolkit.telemetry.unified", false);
"#;

#[derive(Debug, Clone)]
pub struct Options {
    /// Path to the program. Standard locations are searched when it is missing.
    pub firefox: Option<PathBuf>,
    pub headless: bool,
    pub data_dir: PathBuf,
}

/// Running Firefox. The lock is held as long as the profile is in use.
pub(crate) struct Process {
    pub(crate) child: Child,
    pub(crate) url: String,
    profile: PathBuf,
    _lock: File,
}

impl Process {
    /// Deletes cookies, history and everything else left by the browser.
    ///
    /// Processes of Firefox may hold files for a moment, longer on a busy disk. Whatever remains is
    /// deleted before the profile is used again.
    pub(crate) async fn clean(&self) {
        for _ in 0..50 {
            if fs::remove_dir_all(&self.profile).is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

pub(crate) async fn start(options: &Options) -> Result<Process, EngineError> {
    let firefox = match &options.firefox {
        Some(path) => path.clone(),
        None => find().ok_or_else(|| {
            EngineError::new(ErrorCode::Unavailable, "Firefox was not found. Pass its path with --firefox.")
        })?,
    };
    let (profile, lock) =
        profile(&options.data_dir.join("bidi")).map_err(|error| failed(format!("browser profile: {error}")))?;
    bind_children().map_err(|error| failed(format!("process supervision: {error}")))?;

    let mut command = Command::new(&firefox);
    command
        .arg("--profile")
        .arg(&profile)
        .args(["--no-remote", "--remote-debugging-port=0", "--width", "1280", "--height", "900", "about:blank"])
        .envs([("MOZ_CRASHREPORTER_DISABLE", "1"), ("MOZ_HEADLESS_WIDTH", "1280"), ("MOZ_HEADLESS_HEIGHT", "900")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if options.headless {
        command.arg("--headless");
    }
    let mut child = command
        .spawn()
        .map_err(|error| EngineError::new(ErrorCode::Unavailable, format!("{}: {error}", firefox.display())))?;
    let stderr = child.stderr.take().ok_or_else(|| failed("Firefox has no error stream"))?;
    let mut lines = BufReader::new(stderr).lines();
    let announced = async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some((_, url)) = line.split_once(ANNOUNCEMENT) {
                return Some(url.trim().to_owned());
            }
        }
        None
    };
    let url = tokio::time::timeout(START, announced)
        .await
        .ok()
        .flatten()
        .ok_or_else(|| EngineError::new(ErrorCode::Unavailable, "Firefox did not start its remote interface"))?;
    // A full pipe would stop Firefox, so the rest of the output is discarded.
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    Ok(Process { child, url, profile, _lock: lock })
}

/// Creates an empty profile in the first place not used by another server.
fn profile(dir: &Path) -> io::Result<(PathBuf, File)> {
    fs::create_dir_all(dir)?;
    for number in 1..=MAX_PROFILES {
        let lock = File::create(dir.join(format!("profile-{number}.lock")))?;
        if lock.try_lock().is_ok() {
            let profile = dir.join(format!("profile-{number}"));
            // A terminated server leaves its profile behind.
            if profile.exists() && fs::remove_dir_all(&profile).is_err() {
                continue;
            }
            fs::create_dir(&profile)?;
            fs::write(profile.join("user.js"), PREFERENCES)?;
            return Ok((profile, lock));
        }
    }
    Err(io::Error::other("too many browsers are running"))
}

fn find() -> Option<PathBuf> {
    let env = |name: &str| std::env::var_os(name).map(PathBuf::from);
    let known: Vec<PathBuf> = if cfg!(windows) {
        ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(env)
            .map(|dir| dir.join(r"Mozilla Firefox\firefox.exe"))
            .collect()
    } else if cfg!(target_os = "macos") {
        vec!["/Applications/Firefox.app/Contents/MacOS/firefox".into()]
    } else {
        std::env::var_os("PATH").iter().flat_map(std::env::split_paths).map(|dir| dir.join("firefox")).collect()
    };
    known.into_iter().find(|path| path.is_file())
}

/// Ties the life of Firefox to this process, even if it is terminated.
///
/// Children inherit the job object, and Windows ends all of them when the last
/// handle disappears together with this process.
#[cfg(windows)]
fn bind_children() -> Result<(), win32job::JobError> {
    use std::sync::{Mutex, PoisonError};
    static BOUND: Mutex<bool> = Mutex::new(false);
    let mut bound = BOUND.lock().unwrap_or_else(PoisonError::into_inner);
    if *bound {
        return Ok(());
    }
    let mut limits = win32job::ExtendedLimitInfo::new();
    limits.limit_kill_on_job_close();
    let job = win32job::Job::create_with_limit_info(&limits)?;
    job.assign_current_process()?;
    // The handle has to stay open until the process ends.
    std::mem::forget(job);
    *bound = true;
    Ok(())
}

#[cfg(not(windows))]
#[expect(clippy::unnecessary_wraps, reason = "the signature is shared with the Windows variant")]
fn bind_children() -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_profile_is_never_shared_or_reused() {
        let dir = std::env::temp_dir().join(format!("remote-lisek-profile-{}", std::process::id()));
        let (first, lock) = profile(&dir).unwrap();
        let (second, _second_lock) = profile(&dir).unwrap();
        assert_ne!(first, second);
        fs::write(first.join("cookies.sqlite"), "left").unwrap();
        drop(lock);
        let (again, _lock) = profile(&dir).unwrap();
        assert_eq!(again, first);
        assert!(!again.join("cookies.sqlite").exists());
        fs::remove_dir_all(dir).ok();
    }
}
