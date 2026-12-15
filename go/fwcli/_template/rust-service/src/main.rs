//! Binary entry point for Sample Title (`sample-app`): `serve` (default), `openapi`, `sync`.

use std::env;
use std::process::ExitCode;

use seroni_core::{Boot, launch};

use sample_app::app::{build, new_app};

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let (app, declared) = new_app();
    let args: Vec<String> = env::args()
        .enumerate()
        .filter(|(i, a)| !(*i == 1 && a == "serve"))
        .map(|(_, a)| a)
        .collect();

    launch(app, args, async |boot: &mut Boot| {
        let _services = build(boot, &declared).await?;
        Ok(())
    })
    .await
}
