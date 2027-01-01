//! Files describing running hosts.
//!
//! They are only hints for discovery: a file may outlive its process when the
//! browser terminates the host, so every reader has to verify the connection.

use std::path::{Path, PathBuf};
use std::time::SystemTime;
use std::{fs, io};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Instance {
    pub socket: String,
    pub pid: u32,
    pub version: String,
}

#[derive(Debug, Clone)]
pub struct Instances {
    dir: PathBuf,
}

impl Instances {
    /// Uses the `instances` directory below the data directory of the program.
    pub fn new(data_dir: &Path) -> Self {
        Self { dir: data_dir.join("instances") }
    }

    /// Creates the directory, which also holds the sockets on Unix.
    pub fn prepare(&self) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        restrict(&self.dir)
    }

    /// Publishes a host which already accepts connections and returns the path of its file.
    pub fn publish(&self, instance: &Instance) -> io::Result<PathBuf> {
        let path = self.dir.join(format!("{}.json", instance.pid));
        fs::write(&path, serde_json::to_vec(instance)?)?;
        Ok(path)
    }

    /// Lists hosts, the most recently started first.
    pub fn list(&self) -> Vec<(PathBuf, Instance)> {
        let mut found: Vec<(SystemTime, PathBuf, Instance)> = fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let instance = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
                Some((entry.metadata().ok()?.modified().ok()?, path, instance))
            })
            .collect();
        found.sort_by_key(|(modified, ..)| std::cmp::Reverse(*modified));
        found.into_iter().map(|(_, path, instance)| (path, instance)).collect()
    }
}

#[cfg(unix)]
fn restrict(dir: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
#[expect(clippy::unnecessary_wraps, reason = "the signature is shared with the Unix variant")]
fn restrict(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn damaged_files_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let instances = Instances::new(dir.path());
        assert_eq!(instances.list(), Vec::new());
        let instance = Instance { socket: "a".into(), pid: 7, version: "1".into() };
        instances.prepare().unwrap();
        let path = instances.publish(&instance).unwrap();
        fs::write(dir.path().join("instances/8.json"), b"{").unwrap();
        assert_eq!(instances.list(), vec![(path, instance)]);
    }
}
