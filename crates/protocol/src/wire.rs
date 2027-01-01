//! Framing and message envelopes.

use serde::{Deserialize, Serialize};

/// Largest message sent towards the extension. Firefox rejects more than 1 MB.
pub const MAX_COMMAND: usize = 1_000_000;

/// Largest message accepted from the extension.
pub const MAX_REPLY: usize = 48 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("message of {size} bytes exceeds the limit of {limit} bytes")]
    TooLarge { size: usize, limit: usize },
}

/// Prefixes a JSON document with its length.
pub fn frame(json: &[u8], limit: usize) -> Result<Vec<u8>, FrameError> {
    let too_large = || FrameError::TooLarge { size: json.len(), limit };
    let size = u32::try_from(json.len()).map_err(|_| too_large())?;
    if json.len() > limit {
        return Err(too_large());
    }
    let mut out = Vec::with_capacity(json.len() + 4);
    out.extend_from_slice(&size.to_ne_bytes());
    out.extend_from_slice(json);
    Ok(out)
}

/// Decodes and checks a length prefix before anything is allocated.
pub fn frame_len(header: [u8; 4], limit: usize) -> Result<usize, FrameError> {
    let size = usize::try_from(u32::from_ne_bytes(header)).unwrap_or(usize::MAX);
    if size > limit { Err(FrameError::TooLarge { size, limit }) } else { Ok(size) }
}

/// First message of a client on the local pipe.
#[derive(Debug, Serialize, Deserialize)]
pub struct Hello {
    pub client: String,
    pub version: String,
}

/// One block of a tool result, in the shape defined by MCP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Content {
    Text {
        text: String,
    },
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
}

impl Content {
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }
}

pub type Output = Vec<Content>;

/// Machine-readable cause of a failed operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// The browser, the extension or the host cannot be reached.
    Unavailable,
    /// The user has not granted, or has refused, the required access.
    Denied,
    /// A tab, a document or an element no longer exists.
    Gone,
    /// The arguments cannot be applied.
    Invalid,
    /// The engine does not offer this operation.
    Unsupported,
    /// The connection was lost after the operation had been sent.
    OutcomeUnknown,
    /// The browser reported a failure.
    #[serde(other)]
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, thiserror::Error)]
#[error("{message}")]
pub struct EngineError {
    pub code: ErrorCode,
    pub message: String,
}

impl EngineError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// Answer of the extension to one request.
#[derive(Debug, Deserialize)]
pub struct Reply {
    pub id: u64,
    #[serde(default)]
    pub ok: Option<Output>,
    #[serde(default)]
    pub err: Option<EngineError>,
}

impl Reply {
    pub fn into_result(self) -> Result<Output, EngineError> {
        match (self.ok, self.err) {
            (_, Some(error)) => Err(error),
            (Some(output), None) => Ok(output),
            (None, None) => Err(EngineError::new(ErrorCode::Failed, "the extension returned an empty answer")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_round_trips_its_length() {
        let framed = frame(b"{\"a\":1}", 100).unwrap();
        assert_eq!(frame_len(framed[..4].try_into().unwrap(), 100).unwrap(), 7);
        assert_eq!(&framed[4..], b"{\"a\":1}");
    }

    #[test]
    fn oversized_frames_are_rejected_in_both_directions() {
        assert!(frame(&[b' '; 11], 10).is_err());
        assert!(frame_len(u32::MAX.to_ne_bytes(), MAX_REPLY).is_err());
    }

    #[test]
    fn unknown_error_codes_are_accepted() {
        let reply: Reply = serde_json::from_str(r#"{"id":1,"err":{"code":"novel","message":"x"}}"#).unwrap();
        assert_eq!(reply.into_result().unwrap_err().code, ErrorCode::Failed);
    }

    #[test]
    fn error_wins_over_a_result() {
        let reply: Reply = serde_json::from_str(r#"{"id":1,"ok":[],"err":{"code":"denied","message":"x"}}"#).unwrap();
        assert_eq!(reply.into_result().unwrap_err().code, ErrorCode::Denied);
    }
}
