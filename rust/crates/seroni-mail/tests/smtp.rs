//! Direct mail drivers: `mail.driver=smtp` through a fake SMTP server and `mail.driver=custom`
//! through a recording [`MailSender`] (`docs/contracts/standalone.md` section 4).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
#![cfg(feature = "postgres")]

use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use jiff::Timestamp;
use serde::Serialize;
use seroni_core::config::Environment;
use seroni_core::metrics::Metrics;
use seroni_core::{AppBuilder, AppName, ClientId, Context, FixedClock, PrincipalId};
use seroni_db::{Db, Reader, migrations};
use seroni_mail::{
    Address, Mail, MailBuildOptions, MailDriver, MailError, MailItem, MailModule, MailSendError,
    MailSender, MailType, Mails, SendFuture,
};
use seroni_usecase::{
    Authorized, DomainEvent, ErrorCode, EventMetadata, EventType, Events, Grant, ModuleStep,
    OutboxModule, Plan, UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};
use sqlx::PgPool;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::time::sleep;
use tracing::subscriber::{set_default, set_global_default};
use tracing_subscriber::fmt::MakeWriter;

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

/// One declared type for every test of this binary: a message type's identity is the instance.
fn invoice_type() -> MailType {
    static TYPE: OnceLock<MailType> = OnceLock::new();
    TYPE.get_or_init(|| {
        MailType::new(
            "orders:billing:invoice:sent",
            "Invoice sent",
            "Sent when an invoice is issued.",
        )
    })
    .clone()
}

fn invoice_mail(recipient: &str) -> Mail {
    Mail::builder(invoice_type())
        .to(Address::named(recipient, "Alice"))
        .cc(Address::new("finance@acme.example"))
        .bcc(Address::new("audit@acme.example"))
        .reply_to("support@orders.example")
        .subject("Invoice #42")
        .text("Hello Alice.\r\n.Leading dot line")
        .html("<p>Hello <b>Alice</b></p>")
        .reference("invoice:42")
        .build()
        .unwrap()
}

fn acme() -> Context {
    Context::service(
        ClientId::new("acme").unwrap(),
        PrincipalId::new("svc_test").unwrap(),
    )
}

/// A custom sender that remembers what it was given and can be told to fail.
#[derive(Clone, Default)]
struct Recorder {
    items: Arc<Mutex<Vec<MailItem>>>,
    fail: bool,
    /// How long the sender takes to answer.
    delay: Duration,
    /// Set once the sender has answered.
    answered: Arc<AtomicBool>,
}

impl MailSender for Recorder {
    fn send<'a>(&'a self, item: &'a MailItem) -> SendFuture<'a> {
        self.items.lock().unwrap().push(item.clone());
        let fail = self.fail;
        let delay = self.delay;
        let answered = Arc::clone(&self.answered);
        Box::pin(async move {
            sleep(delay).await;
            answered.store(true, Ordering::SeqCst);
            if fail {
                Err(MailSendError::new("provider is down"))
            } else {
                Ok(())
            }
        })
    }
}

#[derive(Debug, Serialize)]
struct InvoiceSent {
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for InvoiceSent {
    const TYPE: EventType = EventType::of("orders:billing:invoice:sent");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct SendInvoice {
    events: Events,
    mails: Mails,
}

struct SendInvoiceCmd {
    mail: Mail,
    /// Fail the run after the mail step, so the transaction rolls back.
    fail: bool,
}

impl UseCase for SendInvoice {
    const NAME: UseCaseName = UseCaseName::of("send-invoice");
    type Command = SendInvoiceCmd;
    type Event = InvoiceSent;

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::public())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let event = InvoiceSent {
            meta: self.events.metadata::<InvoiceSent>(ctx, "inv_42"),
        };
        let step = self
            .mails
            .mail(ctx, cmd.mail.clone())
            .map_err(|_| UseCaseError::internal(ErrorCode::of("MAIL")))?;
        let mut plan = Plan::emit(event).and_step(step);
        if cmd.fail {
            plan = plan.and_step(ModuleStep::statement(ctx, |tx| {
                Box::pin(async move {
                    sqlx::query("SELECT 1 / 0")
                        .execute(tx.conn())
                        .await
                        .map_err(|_| UseCaseError::internal(ErrorCode::of("FORCED_FAIL")))?;
                    Ok(())
                })
            }));
        }
        Ok(plan)
    }
}

struct Rig {
    db: Db,
    mails: Mails,
    uc: SendInvoice,
    runner: UseCases,
    metrics: Metrics,
}

type Built = (Mails, UseCases, Events, Metrics);

/// Builds the mail module under `env` (plus `APP_ENV=test`), with `sender` for `custom`.
async fn build_rig(env: &[(&str, &str)], sender: Option<Recorder>) -> Result<Rig, String> {
    let db = fresh_outbox_db().await;
    let mut pairs = vec![("APP_ENV", "test")];
    pairs.extend_from_slice(env);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .clock(Arc::new(FixedClock::at(
            "2026-12-18T12:00:00Z".parse::<Timestamp>().unwrap(),
        )))
        .environment(Environment::from_pairs(pairs));
    app.module(OutboxModule);
    let mail_decl = app.module(MailModule::new([invoice_type()]));
    let configured = app.configure().await.unwrap();

    let slot: Arc<Mutex<Option<Built>>> = Arc::new(Mutex::new(None));
    let slot_c = Arc::clone(&slot);
    let db_c = db.clone();
    configured
        .build(async move |boot| {
            let mut opts = MailBuildOptions::default();
            if let Some(sender) = sender {
                opts = opts.sender(sender);
            }
            let mails = mail_decl.build(boot, Some(&db_c), opts)?;
            let runner =
                UseCases::new(db_c, boot.clock(), boot.ids().clone(), boot.metrics()).unwrap();
            let events = Events::new(boot.clock(), boot.ids().clone());
            *slot_c.lock().unwrap() = Some((mails, runner, events, boot.metrics().clone()));
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;
    let (mails, runner, events, metrics) = slot.lock().unwrap().take().unwrap();
    let uc = SendInvoice {
        events,
        mails: mails.clone(),
    };
    Ok(Rig {
        db,
        mails,
        uc,
        runner,
        metrics,
    })
}

fn counter(metrics: &Metrics, family: &str) -> f64 {
    metrics
        .snapshot()
        .families()
        .iter()
        .find(|f| f.name == family)
        .and_then(|f| {
            f.samples
                .iter()
                .find(|s| s.label_values == [invoice_type().code()])
        })
        .map_or(0.0, |s| s.value)
}

async fn mail_rows(db: &Db) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM outbox_messages WHERE type = 'MAIL'")
        .fetch_one(db.pool())
        .await
        .unwrap()
}

/// Waits (up to five seconds) for `done`; the send runs on a task after the commit.
async fn until(done: impl Fn() -> bool) {
    for _ in 0..250 {
        if done() {
            return;
        }
        sleep(Duration::from_millis(20)).await;
    }
    panic!("gave up waiting");
}

#[derive(Clone, Default)]
struct LogCapture(Arc<Mutex<Vec<u8>>>);

impl LogCapture {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

struct CaptureWriter(Arc<Mutex<Vec<u8>>>);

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

fn smtp_env(port: &str) -> Vec<(&str, &str)> {
    vec![
        ("MAIL_DRIVER", "smtp"),
        ("MAIL_SMTP_HOST", "127.0.0.1"),
        ("MAIL_SMTP_PORT", port),
        ("MAIL_SMTP_FROM", "noreply@orders.example"),
        ("MAIL_SMTP_USERNAME", "mailer"),
        ("MAIL_SMTP_PASSWORD", "super-secret-pass"),
        ("MAIL_SMTP_TLS", "none"),
    ]
}

#[tokio::test]
async fn smtp_tls_none_refused_in_production() {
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
    let mail_decl = app.module(MailModule::new([invoice_type()]));
    let configured = app.configure().await.unwrap();
    let err = configured
        .build(async move |boot| {
            let _ = mail_decl.build(boot, None, MailBuildOptions::default())?;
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

/// `conformance/mail/smtp.json`: every `invalidFrom` value of `mail.smtp.from` is refused at
/// start-up, and each of the vector's own `from` settings is accepted.
#[tokio::test]
async fn smtp_from_of_the_vector_is_refused_at_startup_when_invalid() {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../conformance/mail/smtp.json");
    let v: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(path).expect("read smtp.json"))
            .expect("parse smtp.json");
    let build = |from: String| async move {
        let env = Environment::from_pairs([
            ("APP_ENV", "production"),
            ("MAIL_DRIVER", "smtp"),
            ("MAIL_SMTP_HOST", "smtp.example.test"),
            ("MAIL_SMTP_FROM", from.as_str()),
        ]);
        let mut app = AppBuilder::new(AppName::of("orders"))
            .clock(Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH)))
            .environment(env);
        let mail_decl = app.module(MailModule::new([invoice_type()]));
        let configured = app.configure().await.unwrap();
        configured
            .build(async move |boot| {
                let _ = mail_decl.build(boot, None, MailBuildOptions::default())?;
                Ok(())
            })
            .await
    };
    let invalid = v["invalidFrom"].as_array().expect("invalidFrom");
    assert!(!invalid.is_empty());
    for from in invalid {
        let from = from.as_str().expect("string");
        let err = build(from.to_owned())
            .await
            .expect_err(&format!("the from address {from:?} is accepted"));
        assert!(
            err.to_string().contains("mail.smtp.from"),
            "{from:?}: {err}"
        );
    }
    for case in v["cases"].as_array().expect("cases") {
        let from = case["from"].as_str().expect("from");
        build(from.to_owned())
            .await
            .unwrap_or_else(|e| panic!("the from address {from:?} is refused: {e}"));
    }
}

/// With `smtp`, nothing needs the outbox or a database: only the SMTP settings.
#[tokio::test]
async fn smtp_driver_builds_without_the_outbox_or_a_database() {
    let env = Environment::from_pairs([
        ("APP_ENV", "production"),
        ("MAIL_DRIVER", "smtp"),
        ("MAIL_SMTP_HOST", "smtp.example.test"),
        ("MAIL_SMTP_FROM", "noreply@example.test"),
    ]);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .clock(Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH)))
        .environment(env);
    let mail_decl = app.module(MailModule::new([invoice_type()]));
    let configured = app.configure().await.unwrap();
    configured
        .build(async move |boot| {
            let mails = mail_decl.build(boot, None, MailBuildOptions::default())?;
            assert_eq!(mails.driver(), MailDriver::Smtp);
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn use_case_mail_is_sent_over_smtp_once_after_commit_and_writes_no_outbox_row() {
    let (port, captured) = start_mock_smtp(false).await;
    let port_str = port.to_string();
    let rig = build_rig(&smtp_env(&port_str), None).await.unwrap();
    assert_eq!(rig.mails.driver(), MailDriver::Smtp);

    rig.runner
        .run(
            &rig.uc,
            &acme(),
            SendInvoiceCmd {
                mail: invoice_mail("alice@acme.example"),
                fail: false,
            },
        )
        .await
        .unwrap();

    until(|| {
        captured
            .lock()
            .unwrap()
            .commands
            .iter()
            .any(|c| c == "QUIT")
    })
    .await;
    {
        let cap = captured.lock().unwrap();
        assert!(cap.commands.iter().any(|c| c.starts_with("AUTH PLAIN ")));
        assert!(
            cap.commands
                .iter()
                .any(|c| c == "MAIL FROM:<noreply@orders.example>")
        );
        for rcpt in ["alice", "finance", "audit"] {
            let want = format!("RCPT TO:<{rcpt}@acme.example>");
            assert!(cap.commands.contains(&want), "{want}");
        }
        assert_eq!(
            cap.commands.iter().filter(|c| c.as_str() == "DATA").count(),
            1,
            "the mail is sent once"
        );
        assert!(cap.data.contains("Subject: Invoice #42"));
        assert!(cap.data.contains("multipart/alternative"));
        assert!(cap.data.contains("Reply-To: support@orders.example"));
        assert!(!cap.data.contains("audit@acme.example"));
    }
    assert_eq!(mail_rows(&rig.db).await, 0, "no MAIL row under smtp");
    assert_eq!(counter(&rig.metrics, "fw_mail_messages_total"), 1.0);
    assert_eq!(counter(&rig.metrics, "fw_mail_send_failures_total"), 0.0);
}

#[tokio::test]
async fn failed_run_sends_no_mail() {
    let (port, captured) = start_mock_smtp(false).await;
    let port_str = port.to_string();
    let rig = build_rig(&smtp_env(&port_str), None).await.unwrap();

    let result = rig
        .runner
        .run(
            &rig.uc,
            &acme(),
            SendInvoiceCmd {
                mail: invoice_mail("alice@acme.example"),
                fail: true,
            },
        )
        .await;
    assert!(result.is_err(), "the run must fail");

    sleep(Duration::from_millis(400)).await;
    assert!(
        captured.lock().unwrap().commands.is_empty(),
        "a run that rolled back must not send its mail"
    );
    assert_eq!(counter(&rig.metrics, "fw_mail_messages_total"), 0.0);
    assert_eq!(counter(&rig.metrics, "fw_mail_send_failures_total"), 0.0);
    assert_eq!(mail_rows(&rig.db).await, 0);
}

#[tokio::test]
async fn sender_error_after_commit_does_not_fail_the_use_case_and_is_counted_and_logged() {
    let (port, _captured) = start_mock_smtp(true).await;
    let port_str = port.to_string();
    let rig = build_rig(&smtp_env(&port_str), None).await.unwrap();

    let capture = LogCapture::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(capture.clone())
        .with_ansi(false)
        .finish();
    // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
    set_global_default(tracing_subscriber::registry()).ok();
    let _guard = set_default(subscriber);

    // The use case commits although the provider refuses the recipient.
    rig.runner
        .run(
            &rig.uc,
            &acme(),
            SendInvoiceCmd {
                mail: invoice_mail("secret-recipient@private.example"),
                fail: false,
            },
        )
        .await
        .unwrap();

    until(|| counter(&rig.metrics, "fw_mail_send_failures_total") >= 1.0).await;
    assert_eq!(counter(&rig.metrics, "fw_mail_send_failures_total"), 1.0);
    assert_eq!(counter(&rig.metrics, "fw_mail_messages_total"), 0.0);
    let logs = capture.text();
    assert!(logs.contains("ERROR"), "{logs}");
    assert!(
        logs.contains("invoice:42"),
        "the reference is logged: {logs}"
    );
    assert!(
        !logs.contains("secret-recipient@private.example"),
        "a recipient must never be logged: {logs}"
    );
}

#[tokio::test]
async fn custom_sender_is_given_the_mail_row_document_after_commit_and_no_row_is_written() {
    let recorder = Recorder::default();
    let rig = build_rig(&[("MAIL_DRIVER", "custom")], Some(recorder.clone()))
        .await
        .unwrap();
    assert_eq!(rig.mails.driver(), MailDriver::Custom);

    let cx = acme();
    let mail = invoice_mail("alice@acme.example");
    rig.runner
        .run(
            &rig.uc,
            &cx,
            SendInvoiceCmd {
                mail: mail.clone(),
                fail: false,
            },
        )
        .await
        .unwrap();

    until(|| !recorder.items.lock().unwrap().is_empty()).await;
    let items = recorder.items.lock().unwrap().clone();
    assert_eq!(items.len(), 1, "sent once");
    let item = &items[0];
    // What the platform driver would have been sent: the item document of the same mail.
    let doc: MailItem = serde_json::from_str(&mail.item_json(&cx, &item.id)).unwrap();
    assert_eq!(*item, doc);
    assert_eq!(item.mail_type, "orders:billing:invoice:sent");
    assert_eq!(item.reference.as_deref(), Some("invoice:42"));
    assert_eq!(item.client_code.as_deref(), Some("acme"));
    assert_eq!(item.reply_to.as_deref(), Some("support@orders.example"));
    assert_eq!((item.to.len(), item.cc.len(), item.bcc.len()), (1, 1, 1));
    assert_eq!(mail_rows(&rig.db).await, 0, "no MAIL row under custom");
    until(|| counter(&rig.metrics, "fw_mail_messages_total") >= 1.0).await;
}

#[tokio::test]
async fn failed_run_sends_no_mail_through_a_custom_sender() {
    let recorder = Recorder::default();
    let rig = build_rig(&[("MAIL_DRIVER", "custom")], Some(recorder.clone()))
        .await
        .unwrap();
    let result = rig
        .runner
        .run(
            &rig.uc,
            &acme(),
            SendInvoiceCmd {
                mail: invoice_mail("alice@acme.example"),
                fail: true,
            },
        )
        .await;
    assert!(result.is_err());
    sleep(Duration::from_millis(200)).await;
    assert!(recorder.items.lock().unwrap().is_empty());
}

#[tokio::test]
async fn send_in_a_transaction_the_caller_owns_is_refused_under_smtp_and_custom() {
    let (port, captured) = start_mock_smtp(false).await;
    let port_str = port.to_string();
    let recorder = Recorder::default();
    let smtp = build_rig(&smtp_env(&port_str), None).await.unwrap();
    let custom = build_rig(&[("MAIL_DRIVER", "custom")], Some(recorder.clone()))
        .await
        .unwrap();

    for rig in [&smtp, &custom] {
        let mut tx = rig.db.begin_read_committed().await.unwrap();
        let err = rig
            .mails
            .send(&mut tx, &acme(), invoice_mail("alice@acme.example"))
            .await
            .unwrap_err();
        let MailError::Refused(text) = &err else {
            panic!("expected Refused, got {err:?}");
        };
        assert!(
            text.contains("send_alone") && text.contains("Mails::mail"),
            "the refusal names the alternatives: {text}"
        );
        tx.commit().await.unwrap();
        assert_eq!(mail_rows(&rig.db).await, 0);
    }
    sleep(Duration::from_millis(200)).await;
    assert!(captured.lock().unwrap().commands.is_empty());
    assert!(recorder.items.lock().unwrap().is_empty());
}

#[tokio::test]
async fn send_alone_calls_the_sender_at_once_and_returns_its_error() {
    let ok = Recorder::default();
    let rig = build_rig(&[("MAIL_DRIVER", "custom")], Some(ok.clone()))
        .await
        .unwrap();
    rig.mails
        .send_alone(&acme(), invoice_mail("alice@acme.example"))
        .await
        .unwrap();
    assert_eq!(
        ok.items.lock().unwrap().len(),
        1,
        "called before it returns"
    );
    assert_eq!(mail_rows(&rig.db).await, 0);
    assert_eq!(counter(&rig.metrics, "fw_mail_messages_total"), 1.0);

    let failing = Recorder {
        fail: true,
        ..Recorder::default()
    };
    let rig = build_rig(&[("MAIL_DRIVER", "custom")], Some(failing))
        .await
        .unwrap();
    let err = rig
        .mails
        .send_alone(&acme(), invoice_mail("alice@acme.example"))
        .await
        .unwrap_err();
    let MailError::Send(cause) = &err else {
        panic!("expected Send, got {err:?}");
    };
    assert_eq!(cause.to_string(), "provider is down");
    assert_eq!(counter(&rig.metrics, "fw_mail_messages_total"), 0.0);
    assert_eq!(
        counter(&rig.metrics, "fw_mail_send_failures_total"),
        1.0,
        "a failed send-alone is counted"
    );
}

/// `run` returns only after the sender has answered: the send is awaited, not spawned.
#[tokio::test]
async fn use_case_run_returns_only_after_a_slow_sender_has_answered() {
    let slow = Recorder {
        delay: Duration::from_millis(400),
        ..Recorder::default()
    };
    let rig = build_rig(&[("MAIL_DRIVER", "custom")], Some(slow.clone()))
        .await
        .unwrap();
    rig.runner
        .run(
            &rig.uc,
            &acme(),
            SendInvoiceCmd {
                mail: invoice_mail("alice@acme.example"),
                fail: false,
            },
        )
        .await
        .unwrap();
    assert!(
        slow.answered.load(Ordering::SeqCst),
        "run returned before the sender answered"
    );
    assert_eq!(counter(&rig.metrics, "fw_mail_messages_total"), 1.0);
}

/// An expired mail reaches no sender, on the plan-step path (WARN, no failure) and on
/// send-alone (the distinct `Expired` error).
#[tokio::test]
async fn expired_mail_reaches_no_sender_on_either_path() {
    let recorder = Recorder::default();
    let rig = build_rig(&[("MAIL_DRIVER", "custom")], Some(recorder.clone()))
        .await
        .unwrap();
    // The rig's clock stands at 2026-12-18T12:00:00Z.
    let expired = Mail::builder(invoice_type())
        .to(Address::new("alice@acme.example"))
        .subject("Invoice #42")
        .text("Hello")
        .reference("invoice:42")
        .expires_at("2026-12-18T11:00:00Z".parse().unwrap())
        .build()
        .unwrap();

    let capture = LogCapture::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(capture.clone())
        .with_ansi(false)
        .finish();
    // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
    set_global_default(tracing_subscriber::registry()).ok();
    let _guard = set_default(subscriber);

    rig.runner
        .run(
            &rig.uc,
            &acme(),
            SendInvoiceCmd {
                mail: expired.clone(),
                fail: false,
            },
        )
        .await
        .unwrap();
    let err = rig.mails.send_alone(&acme(), expired).await.unwrap_err();
    assert!(matches!(err, MailError::Expired), "{err:?}");

    assert!(recorder.items.lock().unwrap().is_empty(), "no sender call");
    assert_eq!(counter(&rig.metrics, "fw_mail_send_failures_total"), 0.0);
    assert_eq!(counter(&rig.metrics, "fw_mail_messages_total"), 0.0);
    let logs = capture.text();
    assert!(
        logs.contains("WARN") && logs.contains("invoice:42"),
        "{logs}"
    );
    assert!(!logs.contains("alice@acme.example"), "{logs}");
}

#[tokio::test]
async fn custom_without_a_sender_and_a_sender_without_custom_are_startup_problems() {
    let err = build_rig(&[("MAIL_DRIVER", "custom")], None)
        .await
        .err()
        .expect("custom without a sender must not start");
    assert!(
        err.contains("mail.driver") && err.contains("custom needs a sender"),
        "{err}"
    );

    for (env, what) in [
        (vec![("MAIL_DRIVER", "platform")], "platform"),
        (vec![("MAIL_DRIVER", "log")], "log"),
        (
            vec![
                ("MAIL_DRIVER", "smtp"),
                ("MAIL_SMTP_HOST", "127.0.0.1"),
                ("MAIL_SMTP_FROM", "noreply@orders.example"),
                ("MAIL_SMTP_TLS", "none"),
            ],
            "smtp",
        ),
    ] {
        let err = build_rig(&env, Some(Recorder::default()))
            .await
            .err()
            .unwrap_or_else(|| panic!("a sender with {what} must not start"));
        assert!(err.contains("a sender was given"), "{what}: {err}");
    }
}

#[tokio::test]
async fn custom_is_allowed_in_production() {
    let recorder = Recorder::default();
    let env = Environment::from_pairs([("APP_ENV", "production"), ("MAIL_DRIVER", "custom")]);
    let mut app = AppBuilder::new(AppName::of("orders"))
        .clock(Arc::new(FixedClock::at(Timestamp::UNIX_EPOCH)))
        .environment(env);
    let mail_decl = app.module(MailModule::new([invoice_type()]));
    let configured = app.configure().await.unwrap();
    configured
        .build(async move |boot| {
            let opts = MailBuildOptions::default().sender(recorder);
            let mails = mail_decl.build(boot, None, opts)?;
            assert_eq!(mails.driver(), MailDriver::Custom);
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn smtp_error_never_leaks_recipient_address() {
    let (port, _captured) = start_mock_smtp(true).await;
    let port_str = port.to_string();
    let rig = build_rig(&smtp_env(&port_str), None).await.unwrap();
    let err = rig
        .mails
        .send_alone(&acme(), invoice_mail("secret-recipient@private.example"))
        .await
        .unwrap_err();
    let text = err.to_string();
    assert!(
        !text.contains("secret-recipient@private.example"),
        "SMTP error must never contain recipient address: {text}"
    );
    assert!(text.contains("550"), "expected 550 status in error: {text}");
}
