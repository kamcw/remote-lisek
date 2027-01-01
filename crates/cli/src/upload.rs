//! Files which the assistant may attach to a form.
//!
//! Uploading is turned off until the user lists folders in `config.json`:
//! `{"upload_roots": ["C:\\Users\\me\\Pictures"]}`.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use remote_lisek_protocol::{EngineError, ErrorCode};
use serde::Deserialize;

/// Total size accepted by one call.
const MAX_TOTAL: u64 = 10 * 1024 * 1024;
/// Raw bytes in one message. Divisible by three, so encoded parts can be joined.
const CHUNK: usize = 600_000;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    upload_roots: Vec<PathBuf>,
}

pub(crate) struct Encoded {
    pub(crate) name: String,
    pub(crate) mime: &'static str,
    pub(crate) parts: Vec<String>,
}

/// Resolves links and refuses everything outside the allowed folders.
pub(crate) fn allowed(data_dir: &Path, paths: &[String]) -> Result<Vec<PathBuf>, EngineError> {
    let file = data_dir.join("config.json");
    let config: Config = match fs::read(&file) {
        Ok(json) => serde_json::from_slice(&json).map_err(|error| invalid(format!("{}: {error}", file.display())))?,
        Err(_) => Config::default(),
    };
    let roots: Vec<PathBuf> = config.upload_roots.iter().filter_map(|root| root.canonicalize().ok()).collect();
    if roots.is_empty() {
        let message = format!(
            "Uploading is turned off. The user can allow folders in {} with {{\"upload_roots\": [\"<folder>\"]}}.",
            file.display()
        );
        return Err(EngineError::new(ErrorCode::Denied, message));
    }
    if paths.is_empty() {
        return Err(invalid("`paths` is empty"));
    }
    paths
        .iter()
        .map(|path| {
            // The same answer for missing and forbidden files discloses nothing about the disk.
            let refuse = || EngineError::new(ErrorCode::Denied, format!("{path} is not a file in an allowed folder"));
            let real = Path::new(path).canonicalize().map_err(|_| refuse())?;
            let inside = roots.iter().any(|root| real.starts_with(root)) && real.is_file();
            if inside { Ok(real) } else { Err(refuse()) }
        })
        .collect()
}

/// Reads and encodes files for the extension.
pub(crate) fn encode(paths: &[PathBuf]) -> Result<Vec<Encoded>, EngineError> {
    let mut rest = MAX_TOTAL;
    paths
        .iter()
        .map(|path| {
            let failed = |error: std::io::Error| invalid(format!("{}: {error}", path.display()));
            let mut bytes = Vec::new();
            let read = File::open(path).map_err(failed)?.take(rest + 1).read_to_end(&mut bytes).map_err(failed)?;
            rest = rest
                .checked_sub(read as u64)
                .ok_or_else(|| invalid(format!("the files exceed {} MB in total", MAX_TOTAL / 1024 / 1024)))?;
            Ok(Encoded {
                name: path.file_name().map_or_default(|name| name.to_string_lossy().into_owned()),
                mime: mime(path),
                parts: bytes.chunks(CHUNK).map(|part| STANDARD.encode(part)).collect(),
            })
        })
        .collect()
}

/// Removes the verbatim prefix, which Firefox does not accept.
pub(crate) fn plain(path: &Path) -> String {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned(),
    }
}

fn invalid(message: impl Into<String>) -> EngineError {
    EngineError::new(ErrorCode::Invalid, message)
}

fn mime(path: &Path) -> &'static str {
    let extension = path.extension().map_or_default(|e| e.to_string_lossy().to_ascii_lowercase());
    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "json" => "application/json",
        "xml" => "application/xml",
        "zip" => "application/zip",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_files_below_configured_folders_are_allowed() {
        let dir = tempfile::tempdir().unwrap();
        let (shared, secret) = (dir.path().join("shared"), dir.path().join("secret.txt"));
        fs::create_dir(&shared).unwrap();
        fs::write(&secret, "s").unwrap();
        fs::write(shared.join("a.txt"), "a").unwrap();
        let text = |path: &Path| vec![path.to_string_lossy().into_owned()];

        assert_eq!(allowed(dir.path(), &text(&shared.join("a.txt"))).unwrap_err().code, ErrorCode::Denied);

        let config = serde_json::json!({ "upload_roots": [shared] });
        fs::write(dir.path().join("config.json"), config.to_string()).unwrap();
        assert_eq!(allowed(dir.path(), &text(&shared.join("a.txt"))).unwrap().len(), 1);
        for path in [secret, shared.join("../secret.txt"), shared.join("missing"), shared.clone()] {
            assert!(allowed(dir.path(), &text(&path)).is_err(), "{}", path.display());
        }
    }

    #[test]
    fn parts_join_into_valid_base64() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.PNG");
        let bytes: Vec<u8> = (0..=CHUNK).map(|i| u8::try_from(i % 251).unwrap()).collect();
        fs::write(&path, &bytes).unwrap();
        let encoded = encode(&[path]).unwrap();
        assert_eq!((encoded[0].parts.len(), encoded[0].mime), (2, "image/png"));
        assert_eq!(STANDARD.decode(encoded[0].parts.concat()).unwrap(), bytes);
    }

    #[test]
    fn verbatim_prefixes_are_removed() {
        assert_eq!(plain(Path::new(r"\\?\C:\a")), r"C:\a");
        assert_eq!(plain(Path::new(r"\\?\UNC\nas\a")), r"\\nas\a");
    }
}
