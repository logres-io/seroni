//! `conformance/commands/config-schema-env.txt`: `config-schema --env` writes the commented
//! `.env.example` of env-files contract section 9.
//!
//! The vector is the output of the Go reference application, which also declares settings Rust
//! does not have (`app.log.*`, `tracing.*`). Rust declares the vector's `svc` module and compares
//! every block it writes with the vector's: each must be there, byte for byte, and so must the
//! header.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::time::Duration;

use seroni_conformance::text;
use seroni_core::config::{ConfigUri, Key, Optional, Setting};
use seroni_core::{AppBuilder, AppName, Declarations, Module, ModuleId, Secret};

struct Svc;

impl Module for Svc {
    type Declared = ();
    fn id(&self) -> ModuleId {
        ModuleId::of("svc")
    }
    fn declare(self, d: &mut Declarations<'_>) {
        d.setting(Setting::<String>::new(Key::of("svc.name"), "").required());
        d.setting(Setting::<Secret>::new(Key::of("svc.token"), "A token."));
        d.setting(
            Setting::<Duration>::new(Key::of("svc.wait"), "How long.")
                .default(Duration::from_millis(90 * 60_000 + 1500)),
        );
        d.setting(
            Setting::<Duration>::new(Key::of("svc.short"), "A short wait.")
                .default(Duration::from_micros(1500)),
        );
        d.setting(
            Setting::<Vec<String>>::new(Key::of("svc.tags"), "Tags.").default_list(&["a", "b"]),
        );
        d.setting(Setting::<i64>::new(Key::of("svc.size"), "Size.").default(5_242_880));
        d.setting(Setting::<bool>::new(Key::of("svc.on"), "On <now> & then.").default(true));
        d.setting(Setting::<String>::new(Key::of("svc.empty"), "Empty.").default(""));
        d.setting(Setting::<ConfigUri, Optional>::new(
            Key::of("svc.url"),
            "Where.",
        ));
    }
}

#[test]
fn every_block_rust_writes_is_the_vectors() {
    let vector = text("commands/config-schema-env.txt");
    let mut app = AppBuilder::new(AppName::of("demo"));
    app.module(Svc);
    let mut out = Vec::new();
    app.run_declaration_command("config-schema", vec!["--env".to_owned()], &mut out)
        .unwrap();
    let got = String::from_utf8(out).unwrap();

    let mut blocks = got.split("\n\n");
    let header = blocks.next().unwrap();
    assert!(vector.starts_with(header), "the header differs:\n{header}");
    let mut svc = 0;
    for block in blocks {
        let block = block.trim_end_matches('\n');
        assert!(
            vector.contains(&format!("\n\n{block}\n")),
            "the vector has no block\n{block}\n"
        );
        if block.contains("# SVC_") {
            svc += 1;
        }
    }
    assert_eq!(svc, 9, "every svc setting is written");
}
