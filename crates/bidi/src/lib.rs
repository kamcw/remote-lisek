//! WebDriver BiDi engine: a separate Firefox with native input.

mod actions;
mod browser;
mod connection;
mod launch;
mod state;
mod value;

pub use browser::Browser;
pub use launch::Options;

use remote_lisek_protocol::{EngineError, ErrorCode};

fn failed(message: impl Into<String>) -> EngineError {
    EngineError::new(ErrorCode::Failed, message)
}

fn invalid(message: impl Into<String>) -> EngineError {
    EngineError::new(ErrorCode::Invalid, message)
}
