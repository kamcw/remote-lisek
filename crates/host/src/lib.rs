//! Bridge between the browser and MCP servers.
//!
//! Firefox starts the host and talks to it over standard streams. The host
//! listens on a private local socket with a random name, to which every MCP
//! server connects. Sessions are numbered by the host, so a client can neither
//! choose nor guess the number of another session.

mod bridge;
mod client;
mod instances;
mod socket;

pub use bridge::run;
pub use client::Client;
pub use instances::{Instance, Instances};
