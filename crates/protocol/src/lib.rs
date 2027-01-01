//! Contract shared by the MCP server, the native messaging host and the browser engines.
//!
//! The set of operations is closed: no operation carries executable code to the
//! extension. Framing is identical on the native messaging streams and on the
//! local pipe: a 32-bit length in native byte order followed by JSON.

mod request;
mod wire;

pub use request::{
    ActionArgs, BatchArgs, BatchStep, ClickTarget, ComputerAction, ComputerArgs, FileUploadArgs, FindArgs,
    FormInputArgs, FormValue, JavaScriptArgs, NavigateArgs, PageTextArgs, ReadConsoleArgs, ReadNetworkArgs,
    ReadPageArgs, ResizeArgs, ScrollDirection, TabArgs, TabsContextArgs, TabsCreateArgs, Tool, TreeFilter,
};
pub use wire::{
    Content, EngineError, ErrorCode, FrameError, Hello, MAX_COMMAND, MAX_REPLY, Output, Reply, frame, frame_len,
};

/// Identifier of the browser extension, also listed in the native manifest.
pub const EXTENSION_ID: &str = "remote-lisek@kamcw.github.io";

/// Name under which the browser finds the native messaging host.
pub const HOST_NAME: &str = "remote_lisek";
