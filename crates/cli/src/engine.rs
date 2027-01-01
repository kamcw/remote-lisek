//! Selection of the browser engine and its lazy start.

use std::path::PathBuf;
use std::sync::Arc;

use remote_lisek_bidi::{Browser, Options};
use remote_lisek_host::Client;
use remote_lisek_protocol::{EngineError, ErrorCode, FileUploadArgs, Hello, Output, Tool};
use serde_json::json;
use tokio::sync::Mutex;

use crate::{AnyError, EngineKind, VERSION, paths, upload};

pub(crate) struct Engine {
    data_dir: PathBuf,
    backend: Backend,
}

/// Nothing is connected or started before the first use of a tool.
enum Backend {
    Extension { client: Mutex<Option<Arc<Client>>>, uploads: Mutex<()> },
    Bidi { options: Options, browser: Mutex<Option<Arc<Browser>>> },
}

impl Engine {
    pub(crate) fn new(kind: EngineKind, headless: bool, firefox: Option<PathBuf>) -> Result<Self, AnyError> {
        let data_dir = paths::data_dir()?;
        let backend = match kind {
            EngineKind::Extension => Backend::Extension { client: Mutex::default(), uploads: Mutex::default() },
            EngineKind::Bidi => Backend::Bidi {
                options: Options { firefox, headless, data_dir: data_dir.clone() },
                browser: Mutex::default(),
            },
        };
        Ok(Self { data_dir, backend })
    }

    pub(crate) fn kind(&self) -> EngineKind {
        match self.backend {
            Backend::Extension { .. } => EngineKind::Extension,
            Backend::Bidi { .. } => EngineKind::Bidi,
        }
    }

    pub(crate) async fn call(&self, tool: Tool, client_name: &str) -> Result<Output, EngineError> {
        match &self.backend {
            Backend::Extension { client, uploads } => {
                if matches!(tool, Tool::Javascript(_)) {
                    let message = "Running JavaScript needs the bidi engine.";
                    return Err(EngineError::new(ErrorCode::Unsupported, message));
                }
                let client = self.connected(client, client_name).await?;
                match tool {
                    Tool::FileUpload(args) => {
                        // Parts of two uploads must not be mixed.
                        let _turn = uploads.lock().await;
                        self.upload(&client, &args).await
                    }
                    tool => client.call(&tool).await,
                }
            }
            Backend::Bidi { options, browser } => {
                let tool = match tool {
                    Tool::FileUpload(args) => {
                        let files = upload::allowed(&self.data_dir, &args.paths)?;
                        Tool::FileUpload(FileUploadArgs {
                            paths: files.iter().map(|f| upload::plain(f)).collect(),
                            ..args
                        })
                    }
                    tool => tool,
                };
                let mut slot = browser.lock().await;
                let browser = if let Some(browser) = slot.as_ref().filter(|browser| browser.is_running()) {
                    browser.clone()
                } else {
                    // The previous process has to release its profile first.
                    slot.take();
                    paths::private_data_dir()
                        .map_err(|error| EngineError::new(ErrorCode::Failed, format!("data directory: {error}")))?;
                    slot.insert(Arc::new(Box::pin(Browser::launch(options)).await?)).clone()
                };
                drop(slot);
                Box::pin(browser.call(&tool)).await
            }
        }
    }

    async fn connected(&self, slot: &Mutex<Option<Arc<Client>>>, name: &str) -> Result<Arc<Client>, EngineError> {
        let mut slot = slot.lock().await;
        if let Some(client) = slot.as_ref().filter(|client| client.is_connected()) {
            return Ok(client.clone());
        }
        let hello = Hello { client: name.to_owned(), version: VERSION.to_owned() };
        let client = Client::connect(&self.data_dir, &hello).await.map_err(|error| {
            let message = format!(
                "Firefox is not reachable ({error}). Ask the user to start Firefox, to install the Remote Lisek \
                 extension and to turn it on with its toolbar button. `remote-lisek doctor` shows what is missing."
            );
            EngineError::new(ErrorCode::Unavailable, message)
        })?;
        Ok(slot.insert(Arc::new(client)).clone())
    }

    async fn upload(&self, client: &Client, args: &FileUploadArgs) -> Result<Output, EngineError> {
        let files = upload::encode(&upload::allowed(&self.data_dir, &args.paths)?)?;
        let mut described = Vec::with_capacity(files.len());
        let mut first = true;
        for file in files {
            described.push(json!({ "name": file.name, "mime": file.mime, "parts": file.parts.len() }));
            for data in file.parts {
                client.call(&json!({ "op": "upload_chunk", "args": { "data": data, "first": first } })).await?;
                first = false;
            }
        }
        let args = json!({ "tabId": args.tab_id, "ref": args.reference, "files": described });
        client.call(&json!({ "op": "file_upload", "args": args })).await
    }

    /// Ends a browser started by this process.
    pub(crate) async fn shutdown(&self) {
        if let Backend::Bidi { browser, .. } = &self.backend
            && let Some(browser) = browser.lock().await.take()
        {
            browser.close().await;
        }
    }
}
