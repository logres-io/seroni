//! The push module's start-up: its settings, the rules it declares, the one driver, and the host
//! settings it ignores with one warning (push contract section 18).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

mod common;

use common::{LogCapture, TICKET_KEY, build, offline_db};
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, Boot, StartupError};
use seroni_push::{HOSTING_REFUSED, PushModule};
use tracing::subscriber::{set_default, set_global_default};

fn module() -> PushModule {
    PushModule::new("fulfil")
        .topic("fulfil:order:{id}", &["fulfil:order:view"])
        .topic("fulfil:user:{principal}", &[])
        .public_topic("fulfil:announcements")
}

fn messages(err: &StartupError) -> Vec<String> {
    err.problems().iter().map(ToString::to_string).collect()
}

#[tokio::test]
async fn the_default_is_the_platform_driver_and_the_default_data_limit() {
    let pushes = build(module(), &[("PUSH_TICKET_KEY", TICKET_KEY)], offline_db())
        .await
        .unwrap();
    assert_eq!(pushes.application(), "fulfil");
    assert_eq!(pushes.max_data_bytes(), 16_384);
    assert!(pushes.ignored_settings().is_empty());
    assert_eq!(pushes.rules().len(), 3);
}

#[tokio::test]
async fn the_platform_driver_may_be_named() {
    let pushes = build(
        module(),
        &[("PUSH_TICKET_KEY", TICKET_KEY), ("PUSH_DRIVER", "platform")],
        offline_db(),
    )
    .await;
    assert!(pushes.is_ok(), "{pushes:?}");
}

#[tokio::test]
async fn a_hosting_driver_is_a_start_up_problem_that_names_the_ruling() {
    for driver in ["postgres", "redis", "memory", "POSTGRES"] {
        let err = build(
            module(),
            &[("PUSH_TICKET_KEY", TICKET_KEY), ("PUSH_DRIVER", driver)],
            offline_db(),
        )
        .await
        .unwrap_err();
        let got = messages(&err);
        assert_eq!(got.len(), 1, "{driver}: {got:?}");
        assert!(got[0].contains("key 'push.driver'"), "{driver}: {}", got[0]);
        assert!(got[0].ends_with(HOSTING_REFUSED), "{driver}: {}", got[0]);
    }
    assert!(
        HOSTING_REFUSED.contains("ruling 2026-12-18")
            && HOSTING_REFUSED.contains("the Logres push gateway delivers")
    );
}

#[tokio::test]
async fn an_unknown_driver_is_a_start_up_problem() {
    let err = build(
        module(),
        &[
            ("PUSH_TICKET_KEY", TICKET_KEY),
            ("PUSH_DRIVER", "carrier-pigeon"),
        ],
        offline_db(),
    )
    .await
    .unwrap_err();
    assert!(messages(&err)[0].contains("the only value is platform"));
}

#[tokio::test]
async fn the_ticket_key_is_required() {
    let err = build(module(), &[], offline_db()).await.unwrap_err();
    assert!(
        messages(&err).iter().any(|m| m.contains("push.ticket.key")),
        "{err}"
    );
}

#[tokio::test]
async fn a_malformed_ticket_key_is_a_start_up_problem_and_never_quoted() {
    let err = build(
        module(),
        &[("PUSH_TICKET_KEY", "not-a-key-hunter2")],
        offline_db(),
    )
    .await
    .unwrap_err();
    let got = messages(&err);
    assert!(got[0].contains("key 'push.ticket.key'"), "{got:?}");
    assert!(!got[0].contains("hunter2"), "{got:?}");
}

#[tokio::test]
async fn the_data_limit_is_from_one_to_65536() {
    for bad in ["0", "65537"] {
        let err = build(
            module(),
            &[
                ("PUSH_TICKET_KEY", TICKET_KEY),
                ("PUSH_MAX_DATA_BYTES", bad),
            ],
            offline_db(),
        )
        .await
        .unwrap_err();
        assert!(
            messages(&err)[0].contains("key 'push.max-data-bytes'"),
            "{bad}: {err}"
        );
    }
    let pushes = build(
        module(),
        &[
            ("PUSH_TICKET_KEY", TICKET_KEY),
            ("PUSH_MAX_DATA_BYTES", "65536"),
        ],
        offline_db(),
    )
    .await
    .unwrap();
    assert_eq!(pushes.max_data_bytes(), 65_536);
}

#[tokio::test]
async fn bad_rules_are_start_up_problems_reported_together() {
    let bad = PushModule::new("fulfil")
        .topic("fulfil:order:{id}", &[])
        .topic("other:order:{id}", &["fulfil:order:view"])
        .public_topic("fulfil:a")
        .public_topic("fulfil:a")
        .topic("fulfil:Bad Segment", &["fulfil:x:y"]);
    let err = build(bad, &[("PUSH_TICKET_KEY", TICKET_KEY)], offline_db())
        .await
        .unwrap_err();
    let got = messages(&err);
    assert_eq!(got.len(), 4, "{got:?}");
    assert!(got[0].contains("needs a {principal} placeholder or required permission"));
    assert!(got[1].contains("the first segment must be the application code 'fulfil'"));
    assert!(got[2].contains("fulfil:a is declared twice"));
    assert!(got[3].contains("a pattern segment is"));
}

#[tokio::test]
async fn host_settings_that_are_set_are_ignored_with_one_warning_naming_the_keys() {
    let capture = LogCapture::default();
    // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
    set_global_default(tracing_subscriber::registry()).ok();
    let _guard = set_default(
        tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish(),
    );
    let pushes = build(
        module(),
        &[
            ("PUSH_TICKET_KEY", TICKET_KEY),
            ("PUSH_MAX_STREAMS", "10"),
            ("PUSH_RETENTION", "1h"),
            ("PUSH_RELAY_BATCH", "5"),
            (
                "PUSH_STREAM_SECRET",
                "hunter2-hunter2-hunter2-hunter2-hunter2",
            ),
        ],
        offline_db(),
    )
    .await
    .unwrap();
    assert_eq!(
        pushes.ignored_settings(),
        [
            "push.retention",
            "push.relay.batch",
            "push.max-streams",
            "push.stream.secret"
        ]
    );
    let warnings = capture.warnings();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    for key in pushes.ignored_settings() {
        assert!(warnings[0].contains(key), "{key}: {}", warnings[0]);
    }
    assert!(
        !capture.text().contains("hunter2"),
        "a secret is never logged"
    );
}

#[tokio::test]
async fn no_host_setting_means_no_warning() {
    let capture = LogCapture::default();
    // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
    set_global_default(tracing_subscriber::registry()).ok();
    let _guard = set_default(
        tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish(),
    );
    build(module(), &[("PUSH_TICKET_KEY", TICKET_KEY)], offline_db())
        .await
        .unwrap();
    assert!(capture.warnings().is_empty(), "{:?}", capture.warnings());
}

#[tokio::test]
async fn the_module_contributes_no_migration() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("push-test"))
        .config_dir(dir.path().join("none"))
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("PUSH_TICKET_KEY", TICKET_KEY),
        ]));
    let _declared = app.module(module());
    let configured = app.configure().await.unwrap();
    let built = configured
        .build(async |boot: &mut Boot| {
            assert!(
                boot.migration_sets().is_empty(),
                "{:?}",
                boot.migration_sets()
            );
            Ok(())
        })
        .await;
    assert!(built.is_ok());
}
