//! Helpers shared by the tests of the push module.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic
)] // helpers of a test crate, as tests (clippy.toml)

use std::io;
use std::sync::{Arc, Mutex};

use jiff::Timestamp;
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, Boot, FixedClock, StartupError};
use seroni_db::{Databases, Db};
use seroni_push::{PushModule, Pushes};
use sqlx::postgres::PgPoolOptions;
use tracing_subscriber::fmt::MakeWriter;

/// The `test-2026-a` key of `conformance/push/tickets.json`: a published test key, never a real one.
pub const TICKET_KEY: &str = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc";

pub fn at() -> Timestamp {
    "2026-12-18T10:00:00Z".parse().unwrap()
}

/// A database instance whose pool never connects: for tests that touch no table.
pub fn offline_db() -> Db {
    let pool = PgPoolOptions::new()
        .connect_lazy("postgres://unused@127.0.0.1:1/unused")
        .unwrap();
    Db::from_pool("main", pool, false)
}

/// Declares `module`, configures an application whose environment is `env` (plus the test
/// environment) and builds the push module on `db`.
pub async fn build(
    module: PushModule,
    env: &[(&str, &str)],
    db: Db,
) -> Result<Pushes, StartupError> {
    let dir = tempfile::tempdir().unwrap();
    let mut pairs = vec![("APP_ENV", "test")];
    pairs.extend_from_slice(env);
    let mut app = AppBuilder::new(AppName::of("push-test"))
        .config_dir(dir.path().join("none"))
        .clock(Arc::new(FixedClock::at(at())))
        .environment(Environment::from_pairs(pairs));
    let declared = app.module(module);
    let slot = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let _built = app
        .configure()
        .await?
        .build(async move |boot: &mut Boot| {
            *out.lock().unwrap() = Some(declared.build(boot, &Databases::of(db))?);
            Ok(())
        })
        .await?;
    let pushes = slot.lock().unwrap().take().unwrap();
    Ok(pushes)
}

/// Collects what `tracing` logs, for tests that count warnings.
#[derive(Clone, Default)]
pub struct LogCapture(Arc<Mutex<Vec<u8>>>);

impl LogCapture {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }

    pub fn warnings(&self) -> Vec<String> {
        self.text()
            .lines()
            .filter(|l| l.contains("WARN"))
            .map(str::to_owned)
            .collect()
    }
}

pub struct CaptureWriter(Arc<Mutex<Vec<u8>>>);

impl io::Write for CaptureWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for LogCapture {
    type Writer = CaptureWriter;
    fn make_writer(&'a self) -> Self::Writer {
        CaptureWriter(Arc::clone(&self.0))
    }
}
