//! Standalone SMTP mail driver tests (`docs/contracts/standalone.md` §4).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
#![cfg(feature = "postgres")]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::Timestamp;
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, ClientId, Context, FixedClock, PrincipalId};
use seroni_db::{Db, migrations};
use seroni_mail::{Address, Mail, MailBuildOptions, MailDriver, MailModule, MailType};
use seroni_usecase::{OutboxModule, OutboxWorker, OutboxWorkerOptions};
use sqlx::{PgPool, Row};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

async fn fresh_outbox_db() -> Db {
    let server = seroni_test::postgres().await.unwrap();
    let test_db = server.fresh_database().await.unwrap();
    let pool = PgPool::connect(&test_db.url).await.unwrap();
    migrations::apply("main", &pool, &[seroni_usecase::migration_set()])
        .await
        .unwrap();
    Db::from_pool("main", pool, true)
}

#[derive(Default)]
struct CapturedSmtp {
    commands: Vec<String>,
    data: String,
}

async fn start_mock_smtp(reject_rcpt: bool) -> (u16, Arc<Mutex<CapturedSmtp>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let captured = Arc::new(Mutex::new(CapturedSmtp::default()));
    let cap_clone = Arc::clone(&captured);

    tokio::spawn(async move {
        if let Ok((stream, _)) = listener.accept().await {
            let mut reader = BufReader::new(stream);
            reader
                .get_mut()
                .write_all(b"220 mock-smtp.local ESMTP ready\r\n")
                .await
                .unwrap();

            let mut line = String::new();
            loop {
                line.clear();
                let n = reader.read_line(&mut line).await.unwrap();
                if n == 0 {
                    break;
                }
                let trimmed = line.trim_end_matches(['\r', '\n']).to_owned();
                cap_clone.lock().unwrap().commands.push(trimmed.clone());

                let upper = trimmed.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    reader
                        .get_mut()
                        .write_all(b"250-mock-smtp.local\r\n250 AUTH PLAIN\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("AUTH PLAIN") {
                    reader
                        .get_mut()
                        .write_all(b"235 Authentication succeeded\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("MAIL FROM:") {
                    reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                } else if upper.starts_with("RCPT TO:") {
                    if reject_rcpt {
                        reader
                            .get_mut()
                            .write_all(b"550 User unknown\r\n")
                            .await
                            .unwrap();
                    } else {
                        reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                    }
                } else if upper == "DATA" {
                    reader
                        .get_mut()
                        .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                        .await
                        .unwrap();
                    let mut body = String::new();
                    loop {
                        line.clear();
                        let m = reader.read_line(&mut line).await.unwrap();
                        if m == 0 {
                            break;
                        }
                        if line == ".\r\n" {
                            break;
                        }
                        body.push_str(&line);
                    }
                    cap_clone.lock().unwrap().data = body;
                    reader.get_mut().write_all(b"250 Queued\r\n").await.unwrap();
                } else if upper == "QUIT" {
                    reader.get_mut().write_all(b"221 Bye\r\n").await.unwrap();
                    break;
                } else {
                    reader
                        .get_mut()
                        .write_all(b"500 Unknown command\r\n")
                        .await
                        .unwrap();
                }
            }
        }
    });

    (port, captured)
}

#[tokio::test]
async fn smtp_tls_none_refused_in_production() {
    let db = fresh_outbox_db().await;
    let mail_type = MailType::new(
        "orders:billing:invoice:sent",
        "Invoice sent",
        "Sent when an invoice is issued.",
    );
    let env = Environment::from_pairs([
        ("APP_ENV", "production"),
        ("MAIL_DRIVER", "smtp"),
        ("MAIL_SMTP_HOST", "smtp.example.test"),
        ("MAIL_SMTP_FROM", "noreply@example.test"),
        ("MAIL_SMTP_TLS", "none"),
    ]);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .clock(Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH)))
        .environment(env);
    app.module(OutboxModule);
    let mail_decl = app.module(MailModule::new([mail_type]));
    let configured = app.configure().await.unwrap();
    let err = configured
        .build(async move |boot| {
            let _ = mail_decl.build(boot, Some(&db), MailBuildOptions::default())?;
            Ok(())
        })
        .await
        .unwrap_err();
    let text = err.to_string();
    assert!(
        text.contains("mail.smtp.tls"),
        "expected mail.smtp.tls error, got: {text}"
    );
}

#[tokio::test]
async fn smtp_delivers_outbox_mail_via_standalone_worker() {
    let db = fresh_outbox_db().await;
    let (port, captured) = start_mock_smtp(false).await;
    let mail_type = MailType::new(
        "orders:billing:invoice:sent",
        "Invoice sent",
        "Sent when an invoice is issued.",
    );

    let now: Timestamp = "2026-12-13T12:00:00Z".parse().unwrap();
    let port_str = port.to_string();
    let env = Environment::from_pairs([
        ("APP_ENV", "test"),
        ("MAIL_DRIVER", "smtp"),
        ("MAIL_SMTP_HOST", "127.0.0.1"),
        ("MAIL_SMTP_PORT", port_str.as_str()),
        ("MAIL_SMTP_FROM", "noreply@orders.example"),
        ("MAIL_SMTP_USERNAME", "mailer"),
        ("MAIL_SMTP_PASSWORD", "super-secret-pass"),
        ("MAIL_SMTP_TLS", "none"),
    ]);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .clock(Arc::new(FixedClock::at(now)))
        .environment(env);
    app.module(OutboxModule);
    let mail_decl = app.module(MailModule::new([mail_type.clone()]));
    let configured = app.configure().await.unwrap();

    let mails_slot = Arc::new(Mutex::new(None));
    let worker_slot = Arc::new(Mutex::new(None));
    let mails_c = Arc::clone(&mails_slot);
    let worker_c = Arc::clone(&worker_slot);
    let db_c = db.clone();
    configured
        .build(async move |boot| {
            let mails = mail_decl.build(boot, Some(&db_c), MailBuildOptions::default())?;
            let worker = OutboxWorker::build(
                boot,
                db_c.clone(),
                OutboxWorkerOptions {
                    disable_loops: true,
                    poll_interval: Duration::from_millis(100),
                    ..OutboxWorkerOptions::default()
                },
            )?;
            mails.serve_with_outbox(&worker)?;
            *mails_c.lock().unwrap() = Some(mails);
            *worker_c.lock().unwrap() = Some(worker);
            Ok(())
        })
        .await
        .unwrap();

    let mails = mails_slot.lock().unwrap().take().unwrap();
    let worker = worker_slot.lock().unwrap().take().unwrap();
    assert_eq!(mails.driver(), MailDriver::Smtp);

    let cx = Context::service(
        ClientId::new("acme").unwrap(),
        PrincipalId::new("svc_test").unwrap(),
    );
    let msg = Mail::builder(mail_type)
        .to(Address::named("alice@acme.example", "Alice"))
        .cc(Address::new("finance@acme.example"))
        .bcc(Address::new("audit@acme.example"))
        .subject("Invoice #42")
        .text("Hello Alice.\r\n.Leading dot line")
        .html("<p>Hello <b>Alice</b></p>")
        .build()
        .unwrap();
    mails.send_alone(&cx, msg).await.unwrap();

    let processed = worker.poll_once().await.unwrap();
    assert_eq!(processed, 1);

    let row = sqlx::query("SELECT status, error_message FROM outbox_messages WHERE type = 'MAIL'")
        .fetch_one(db.pool())
        .await
        .unwrap();
    let status: i16 = row.get(0);
    assert_eq!(status, 1);

    let cap = captured.lock().unwrap();
    assert!(cap.commands.iter().any(|c| c.starts_with("AUTH PLAIN ")));
    assert!(
        cap.commands
            .iter()
            .any(|c| c == "MAIL FROM:<noreply@orders.example>")
    );
    assert!(
        cap.commands
            .iter()
            .any(|c| c == "RCPT TO:<alice@acme.example>")
    );
    assert!(
        cap.commands
            .iter()
            .any(|c| c == "RCPT TO:<finance@acme.example>")
    );
    assert!(
        cap.commands
            .iter()
            .any(|c| c == "RCPT TO:<audit@acme.example>")
    );
    assert!(cap.data.contains("Subject: Invoice #42"));
    assert!(cap.data.contains("multipart/alternative"));
    assert!(!cap.data.contains("audit@acme.example"));
}

#[tokio::test]
async fn smtp_error_never_leaks_recipient_address() {
    let db = fresh_outbox_db().await;
    let (port, _captured) = start_mock_smtp(true).await;
    let mail_type = MailType::new(
        "orders:billing:invoice:sent",
        "Invoice sent",
        "Sent when an invoice is issued.",
    );

    let port_str = port.to_string();
    let env = Environment::from_pairs([
        ("APP_ENV", "test"),
        ("MAIL_DRIVER", "smtp"),
        ("MAIL_SMTP_HOST", "127.0.0.1"),
        ("MAIL_SMTP_PORT", port_str.as_str()),
        ("MAIL_SMTP_FROM", "noreply@orders.example"),
        ("MAIL_SMTP_TLS", "none"),
    ]);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .clock(Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH)))
        .environment(env);
    app.module(OutboxModule);
    let mail_decl = app.module(MailModule::new([mail_type.clone()]));
    let configured = app.configure().await.unwrap();
    let mails_slot = Arc::new(Mutex::new(None));
    let mails_c = Arc::clone(&mails_slot);
    let db_c = db.clone();
    configured
        .build(async move |boot| {
            let mails = mail_decl.build(boot, Some(&db_c), MailBuildOptions::default())?;
            *mails_c.lock().unwrap() = Some(mails);
            Ok(())
        })
        .await
        .unwrap();
    let mails = mails_slot.lock().unwrap().take().unwrap();

    let cx = Context::service(
        ClientId::new("acme").unwrap(),
        PrincipalId::new("svc_test").unwrap(),
    );
    let msg = Mail::builder(mail_type)
        .to(Address::new("secret-recipient@private.example"))
        .subject("Test")
        .text("Hi")
        .build()
        .unwrap();
    let payload = msg.item_json(&cx, "01TESTMAILID0");
    let err = mails.deliver_outbox_item(&payload).await.unwrap_err();
    assert!(
        !err.contains("secret-recipient@private.example"),
        "SMTP error must never contain recipient address: {err}"
    );
    assert!(err.contains("550"), "expected 550 status in error: {err}");
}
