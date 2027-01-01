//! Entry point of Remote Lisek: MCP server, native messaging host and setup.

mod engine;
mod install;
mod mcp;
mod paths;
mod upload;

use std::process::ExitCode;

use clap::{Parser, Subcommand, ValueEnum};
use remote_lisek_protocol::EXTENSION_ID;

pub(crate) const VERSION: &str = env!("CARGO_PKG_VERSION");

pub(crate) type AnyError = Box<dyn std::error::Error + Send + Sync>;

/// Control of Firefox for AI assistants over the Model Context Protocol.
#[derive(Parser)]
#[command(name = "remote-lisek", version)]
struct Args {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve MCP over standard input and output.
    Mcp {
        /// Browser engine used by this server.
        #[arg(long, value_enum, default_value_t = EngineKind::Extension)]
        engine: EngineKind,
        /// Start Firefox without a window. Applies to the bidi engine.
        #[arg(long)]
        headless: bool,
        /// Path to Firefox. Applies to the bidi engine.
        #[arg(long, env = "REMOTE_LISEK_FIREFOX")]
        firefox: Option<std::path::PathBuf>,
    },
    /// Register this program in Firefox for the current user.
    Install,
    /// Remove the registration.
    Uninstall,
    /// Check the registration and the connection.
    Doctor,
}

#[derive(Clone, Copy, PartialEq, Eq, ValueEnum)]
pub(crate) enum EngineKind {
    /// The regular Firefox of the user, through the extension.
    Extension,
    /// A separate Firefox profile, through WebDriver BiDi.
    Bidi,
}

fn main() -> ExitCode {
    let started_by_firefox = {
        let mut args = std::env::args().skip(1);
        args.next().is_some_and(|manifest| std::path::Path::new(&manifest).is_absolute())
            && args.next().as_deref() == Some(EXTENSION_ID)
    };
    let result = if started_by_firefox { serve_browser() } else { run(Args::parse().command) };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("remote-lisek: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run(command: Command) -> Result<(), AnyError> {
    match command {
        Command::Mcp { engine, headless, firefox } => {
            runtime()?.block_on(mcp::serve(engine::Engine::new(engine, headless, firefox)?))
        }
        Command::Install => install::install(),
        Command::Uninstall => install::uninstall(),
        Command::Doctor => runtime()?.block_on(install::doctor()),
    }
}

fn serve_browser() -> Result<(), AnyError> {
    Ok(runtime()?.block_on(remote_lisek_host::run(&paths::data_dir()?, VERSION))?)
}

/// One thread is enough, because all work consists of waiting for messages.
fn runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()
}
