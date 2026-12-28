//! Unit and PostgreSQL integration tests for `seroni-mail`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::StatusCode;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, ApplicationCode, FixedClock, PrincipalId, Secret};
use seroni_http::{DispatcherConfig, Router, TestClient};
use seroni_logres::{
    DispatchResult, ReceiverConfig, Receivers, SignatureGate, TestDelivery, deliver_to,
    mail_outcome_delivery, on_mail_outcomes,
};
use seroni_mail::{
    DEFAULT_REPEAT_WINDOW, MAIL_BOUNCED_EVENT, MAIL_COMPLAINED_EVENT, MAIL_DELIVERED_EVENT,
    MAIL_DROPPED_EVENT, MAIL_OUTCOME_EVENTS, MAIL_OUTCOMES_ENDPOINT, MAIL_SENT_EVENT,
    MAIL_TYPE_PAUSED_EVENT, MAIL_TYPE_RESUMED_EVENT, MailDeliveryOutcome, MailDropReason,
    MailModule, MailOutcome, MailType, check_mail_types_for_application,
    mail_outcomes_subscription, mail_outcomes_subscription_code, mail_type_sync_path,
};

#[cfg(feature = "postgres")]
mod pg_tests {
    use std::io;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use serde::Serialize;
    use seroni_core::metrics::Metrics;
    use seroni_core::{ClientId, Context, ServiceError};
    use seroni_db::{Db, DbError, Reader, Tx, migrations};
    use seroni_mail::testing::written_mail;
    use seroni_mail::{
        Address, InvalidMessageReason, Mail, MailBuildOptions, MailDriver, MailError, Mails, item,
    };
    use seroni_usecase::{
        Aggregate, Authorized, ConflictPolicy, DispatchJob, DomainEvent, ErrorCode, EventMetadata,
        EventType, Events, Fresh, Grant, Loaded, ModuleStep, OutboxModule, Plan, Repository,
        UseCase, UseCaseError, UseCaseName, UseCases, Valid, VersionCheck,
    };
    use sqlx::PgPool;
    use tracing::subscriber;
    use tracing_subscriber::fmt::MakeWriter;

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

    async fn fresh_outbox_db() -> Db {
        let server = seroni_test::postgres().await.unwrap();
        let test_db = server.fresh_database().await.unwrap();
        let pool = PgPool::connect(&test_db.url).await.unwrap();
        migrations::apply("main", &pool, &[seroni_usecase::migration_set()])
            .await
            .unwrap();
        Db::from_pool("main", pool, true)
    }

    fn mail_count(metrics: &Metrics, mail_type: &MailType) -> f64 {
        metrics
            .snapshot()
            .families()
            .iter()
            .find(|f| f.name == "fw_mail_messages_total")
            .and_then(|f| {
                f.samples
                    .iter()
                    .find(|s| s.label_values == [mail_type.code()])
            })
            .map_or(0.0, |s| s.value)
    }

    #[derive(Debug, Clone)]
    struct Invoice {
        id: String,
    }

    impl Aggregate for Invoice {
        type Id = String;
        fn id(&self) -> &Self::Id {
            &self.id
        }
    }

    #[derive(Debug, Serialize)]
    struct InvoiceIssuedEvent {
        #[serde(skip)]
        meta: EventMetadata,
        invoice_id: String,
    }

    impl DomainEvent for InvoiceIssuedEvent {
        const TYPE: EventType = EventType::of("test:billing:invoice:issued");
        fn metadata(&self) -> &EventMetadata {
            &self.meta
        }
    }

    struct NoopRepo;

    impl Repository<Invoice> for NoopRepo {
        async fn find(
            &self,
            _db: &Reader<'_>,
            _client: &ClientId,
            _id: &String,
        ) -> Result<Option<Loaded<Invoice>>, DbError> {
            Ok(None)
        }

        async fn insert(
            &self,
            _tx: &mut Tx,
            _client: &ClientId,
            _value: &Invoice,
        ) -> Result<(), DbError> {
            Ok(())
        }

        async fn update(
            &self,
            _tx: &mut Tx,
            _client: &ClientId,
            _value: &Invoice,
            _version: VersionCheck,
        ) -> Result<u64, DbError> {
            Ok(1)
        }

        async fn delete(
            &self,
            _tx: &mut Tx,
            _client: &ClientId,
            _value: &Invoice,
            _version: VersionCheck,
        ) -> Result<u64, DbError> {
            Ok(1)
        }
    }

    /// Repository that fails the first insert with a PostgreSQL serialization error (40001).
    struct ConflictOnceRepo {
        attempts: Arc<AtomicUsize>,
    }

    impl Repository<Invoice> for ConflictOnceRepo {
        async fn find(
            &self,
            _db: &Reader<'_>,
            _client: &ClientId,
            _id: &String,
        ) -> Result<Option<Loaded<Invoice>>, DbError> {
            Ok(None)
        }

        async fn insert(
            &self,
            tx: &mut Tx,
            _client: &ClientId,
            _value: &Invoice,
        ) -> Result<(), DbError> {
            let n = self.attempts.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                // Trigger a genuine PostgreSQL SQLSTATE 40001 serialization failure.
                sqlx::query(
                    "DO $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END $$",
                )
                .execute(tx.conn())
                .await?;
            }
            Ok(())
        }

        async fn update(
            &self,
            _tx: &mut Tx,
            _client: &ClientId,
            _value: &Invoice,
            _version: VersionCheck,
        ) -> Result<u64, DbError> {
            Ok(1)
        }

        async fn delete(
            &self,
            _tx: &mut Tx,
            _client: &ClientId,
            _value: &Invoice,
            _version: VersionCheck,
        ) -> Result<u64, DbError> {
            Ok(1)
        }
    }

    struct IssueInvoiceCmd {
        id: String,
        mails_to_send: Vec<Mail>,
        dispatch_job: Option<DispatchJob>,
        fail_after_mail: bool,
    }

    struct IssueInvoiceUc {
        events: Events,
        mails: Mails,
        repo: NoopRepo,
    }

    impl UseCase for IssueInvoiceUc {
        const NAME: UseCaseName = UseCaseName::of("issue-invoice");
        type Command = IssueInvoiceCmd;
        type Event = InvoiceIssuedEvent;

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
            let event = InvoiceIssuedEvent {
                meta: self.events.metadata::<InvoiceIssuedEvent>(ctx, &cmd.id),
                invoice_id: cmd.id.clone(),
            };
            let mut plan = Plan::save(
                Fresh::new(ctx, Invoice { id: cmd.id.clone() }),
                &self.repo,
                event,
            );
            for m in &cmd.mails_to_send {
                let step = self
                    .mails
                    .mail(ctx, m.clone())
                    .map_err(|_| UseCaseError::internal(ErrorCode::of("MAIL")))?;
                plan = plan.and_step(step);
            }
            if let Some(ref job) = cmd.dispatch_job {
                plan = plan.and_dispatch(job.clone());
            }
            if cmd.fail_after_mail {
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

    struct RetryIssueUc {
        events: Events,
        mails: Mails,
        repo: ConflictOnceRepo,
    }

    impl UseCase for RetryIssueUc {
        const NAME: UseCaseName = UseCaseName::of("retry-issue-invoice");
        type Command = (String, Mail);
        type Event = InvoiceIssuedEvent;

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
            let (id, mail) = &*cmd;
            let event = InvoiceIssuedEvent {
                meta: self.events.metadata::<InvoiceIssuedEvent>(ctx, id),
                invoice_id: id.clone(),
            };
            let step = self
                .mails
                .mail(ctx, mail.clone())
                .map_err(|_| UseCaseError::internal(ErrorCode::of("MAIL")))?;
            // Put the mail step BEFORE the failing repo insert to verify rollback + retry!
            let plan = Plan::emit(event).and_step(step).and_save(
                Fresh::new(ctx, Invoice { id: id.clone() }),
                &self.repo,
                InvoiceIssuedEvent {
                    meta: self.events.metadata::<InvoiceIssuedEvent>(ctx, id),
                    invoice_id: id.clone(),
                },
            );
            Ok(plan)
        }
    }

    struct Rig {
        db: Db,
        mails: Mails,
        runner: UseCases,
        events: Events,
        metrics: Metrics,
        invoice_type: MailType,
        signin_type: MailType,
    }

    async fn build_rig(env_pairs: &[(&str, &str)]) -> Rig {
        let db = fresh_outbox_db().await;
        let invoice_type = MailType::new(
            "test:billing:invoice:issued",
            "Invoice issued",
            "Sent when an invoice is issued.",
        )
        .with_repeat_window(SignedDuration::from_hours(1));
        let signin_type = MailType::new("test:auth:session:sign-in-code", "Sign-in code", "")
            .with_repeat_window(SignedDuration::ZERO);

        let clock = Arc::new(FixedClock::at(
            Timestamp::from_second(1_765_000_000).unwrap(),
        ));
        let mut app = AppBuilder::new(AppName::of("test"))
            .clock(clock)
            .seeded_ids(42)
            .environment(Environment::from_pairs(env_pairs.iter().copied()));
        app.module(OutboxModule);
        let mail_decl = app.module(MailModule::new([invoice_type.clone(), signin_type.clone()]));
        let configured = app.configure().await.unwrap();

        let mails_slot: Arc<Mutex<Option<Mails>>> = Arc::new(Mutex::new(None));
        let runner_slot: Arc<Mutex<Option<UseCases>>> = Arc::new(Mutex::new(None));
        let events_slot: Arc<Mutex<Option<Events>>> = Arc::new(Mutex::new(None));
        let metrics_slot: Arc<Mutex<Option<Metrics>>> = Arc::new(Mutex::new(None));

        let db_clone = db.clone();
        let mails_slot_c = Arc::clone(&mails_slot);
        let runner_slot_c = Arc::clone(&runner_slot);
        let events_slot_c = Arc::clone(&events_slot);
        let metrics_slot_c = Arc::clone(&metrics_slot);

        configured
            .build(async move |boot| {
                let mails = mail_decl.build(boot, Some(&db_clone), MailBuildOptions::default())?;
                let runner =
                    UseCases::new(db_clone, boot.clock(), boot.ids().clone(), boot.metrics())
                        .unwrap();
                let events = Events::new(boot.clock(), boot.ids().clone());
                *mails_slot_c.lock().unwrap() = Some(mails);
                *runner_slot_c.lock().unwrap() = Some(runner);
                *events_slot_c.lock().unwrap() = Some(events);
                *metrics_slot_c.lock().unwrap() = Some(boot.metrics().clone());
                Ok(())
            })
            .await
            .unwrap();

        let mails = mails_slot.lock().unwrap().take().unwrap();
        let runner = runner_slot.lock().unwrap().take().unwrap();
        let events = events_slot.lock().unwrap().take().unwrap();
        let metrics = metrics_slot.lock().unwrap().take().unwrap();

        Rig {
            db,
            mails,
            runner,
            events,
            metrics,
            invoice_type,
            signin_type,
        }
    }

    #[tokio::test]
    async fn platform_driver_in_usecase_writes_outbox_and_redacts_logs() {
        let rig = build_rig(&[("APP_ENV", "test"), ("MAIL_DRIVER", "platform")]).await;
        assert_eq!(rig.mails.driver(), MailDriver::Platform);

        let inv_mail = Mail::builder(rig.invoice_type.clone())
            .to(Address::named("zoe@example.com", "Zoe"))
            .subject("Invoice INV-7")
            .text("Your invoice is ready.")
            .html("<p>Your invoice is ready.</p>")
            .reference("invoice:inv_7")
            .build()
            .unwrap();
        let code_mail = Mail::builder(rig.signin_type.clone())
            .to(Address::new("sam@example.org"))
            .subject("Your code")
            .text("Code: 123456")
            .build()
            .unwrap();
        let job = DispatchJob::builder(
            "test:billing:invoice:remind",
            "https://hooks.example.com/remind",
        )
        .build()
        .unwrap();

        let uc = IssueInvoiceUc {
            events: rig.events.clone(),
            mails: rig.mails.clone(),
            repo: NoopRepo,
        };
        let cx = Context::new(ClientId::new("acme").unwrap());

        let capture = LogCapture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish();

        // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
        subscriber::set_global_default(tracing_subscriber::registry()).ok();
        let _guard = subscriber::set_default(subscriber);
        let _committed = rig
            .runner
            .run(
                &uc,
                &cx,
                IssueInvoiceCmd {
                    id: "inv_7".to_owned(),
                    mails_to_send: vec![inv_mail.clone(), code_mail.clone()],
                    dispatch_job: Some(job),
                    fail_after_mail: false,
                },
            )
            .await
            .unwrap();
        drop(_guard);

        // Verify outbox row types in physical insertion order: MAIL, MAIL, EVENT, DISPATCH_JOB, AUDIT_LOG.
        let types: Vec<String> =
            sqlx::query_scalar("SELECT type FROM outbox_messages ORDER BY ctid")
                .fetch_all(rig.db.pool())
                .await
                .unwrap();
        assert_eq!(
            types,
            vec!["MAIL", "MAIL", "EVENT", "DISPATCH_JOB", "AUDIT_LOG"]
        );

        let rows = written_mail(rig.db.pool()).await.unwrap();
        assert_eq!(rows.len(), 2);

        let first = &rows[0];
        assert_eq!(first.id, first.item.id);
        assert_eq!(first.client_id, "acme");
        assert_eq!(first.payload, item(&cx, &first.id, &inv_mail));
        assert_eq!(first.item.mail_type, rig.invoice_type.code());
        assert_eq!(first.item.subject, "Invoice INV-7");
        assert_eq!(first.item.reference.as_deref(), Some("invoice:inv_7"));
        assert_eq!(first.item.correlation_id, cx.correlation().as_str());
        assert_eq!(first.item.client_code.as_deref(), Some("acme"));
        assert_eq!(first.item.to.len(), 1);
        assert_eq!(first.item.to[0].name.as_deref(), Some("Zoe"));

        assert_eq!(rows[1].item.mail_type, rig.signin_type.code());
        assert!(rows[1].item.html.is_none());

        // message_group must be NULL.
        let group: Option<String> =
            sqlx::query_scalar("SELECT message_group FROM outbox_messages WHERE id = $1")
                .bind(&first.id)
                .fetch_one(rig.db.pool())
                .await
                .unwrap();
        assert!(group.is_none());

        // Metrics incremented once per type after commit.
        assert_eq!(mail_count(&rig.metrics, &rig.invoice_type), 1.0);
        assert_eq!(mail_count(&rig.metrics, &rig.signin_type), 1.0);

        // Platform logs contain metadata only, never PII / subject / bodies.
        let logs = capture.text();
        assert!(logs.contains("mail written to the outbox"), "{logs}");
        assert!(logs.contains(&first.id), "{logs}");
        assert!(logs.contains(rig.invoice_type.code()), "{logs}");
        assert!(logs.contains("recipients=1"), "{logs}");
        for secret in [
            "zoe@example.com",
            "sam@example.org",
            "Invoice INV-7",
            "Your invoice is ready",
            "123456",
        ] {
            assert!(
                !logs.contains(secret),
                "platform log leaked {secret:?}: {logs}"
            );
        }
    }

    #[tokio::test]
    async fn rolled_back_usecase_writes_no_mail_and_does_not_count_or_log() {
        let rig = build_rig(&[("APP_ENV", "test"), ("MAIL_DRIVER", "platform")]).await;
        let inv_mail = Mail::builder(rig.invoice_type.clone())
            .to(Address::new("zoe@example.com"))
            .subject("Invoice INV-8")
            .text("Body")
            .build()
            .unwrap();
        let uc = IssueInvoiceUc {
            events: rig.events.clone(),
            mails: rig.mails.clone(),
            repo: NoopRepo,
        };
        let cx = Context::new(ClientId::new("acme").unwrap());

        let err = rig
            .runner
            .run(
                &uc,
                &cx,
                IssueInvoiceCmd {
                    id: "inv_8".to_owned(),
                    mails_to_send: vec![inv_mail],
                    dispatch_job: None,
                    fail_after_mail: true,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code(), "FORCED_FAIL");

        let rows = written_mail(rig.db.pool()).await.unwrap();
        assert!(rows.is_empty());
        assert_eq!(mail_count(&rig.metrics, &rig.invoice_type), 0.0);
    }

    #[tokio::test]
    async fn conflict_retry_writes_and_counts_mail_once() {
        let rig = build_rig(&[("APP_ENV", "test"), ("MAIL_DRIVER", "platform")]).await;
        let inv_mail = Mail::builder(rig.invoice_type.clone())
            .to(Address::new("zoe@example.com"))
            .subject("Invoice INV-R")
            .text("Retry test")
            .build()
            .unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let uc = RetryIssueUc {
            events: rig.events.clone(),
            mails: rig.mails.clone(),
            repo: ConflictOnceRepo {
                attempts: Arc::clone(&attempts),
            },
        };
        let cx = Context::new(ClientId::new("acme").unwrap());

        rig.runner
            .run_with(
                &uc,
                &cx,
                ("inv_r".to_owned(), inv_mail),
                ConflictPolicy::retry(3, Duration::from_millis(1)),
            )
            .await
            .unwrap();

        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        let rows = written_mail(rig.db.pool()).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(mail_count(&rig.metrics, &rig.invoice_type), 1.0);
    }

    #[tokio::test]
    async fn log_driver_writes_no_mail_row_and_logs_html_bytes_only() {
        let rig = build_rig(&[("APP_ENV", "test"), ("MAIL_DRIVER", "log")]).await;
        assert_eq!(rig.mails.driver(), MailDriver::Log);

        let inv_mail = Mail::builder(rig.invoice_type.clone())
            .to(Address::new("zoe@example.com"))
            .cc(Address::new("accounts@example.com"))
            .subject("Invoice INV-9")
            .text("Sign in: https://app.example.com/s/abc")
            .html("<p>Your invoice is ready.</p>")
            .build()
            .unwrap();

        let uc = IssueInvoiceUc {
            events: rig.events.clone(),
            mails: rig.mails.clone(),
            repo: NoopRepo,
        };
        let cx = Context::new(ClientId::new("acme").unwrap());

        let capture = LogCapture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish();

        // Use current-thread runtime or set_default around the synchronous after_commit via
        // subscriber::with_default on a single-threaded block or current-thread test!
        // Without a listener for the whole process, another test may have `tracing` turn an event off for all.
        subscriber::set_global_default(tracing_subscriber::registry()).ok();
        let _guard = subscriber::set_default(subscriber);
        rig.runner
            .run(
                &uc,
                &cx,
                IssueInvoiceCmd {
                    id: "inv_9".to_owned(),
                    mails_to_send: vec![inv_mail],
                    dispatch_job: None,
                    fail_after_mail: false,
                },
            )
            .await
            .unwrap();
        drop(_guard);

        let types: Vec<String> =
            sqlx::query_scalar("SELECT type FROM outbox_messages ORDER BY created_at, id")
                .fetch_all(rig.db.pool())
                .await
                .unwrap();
        assert_eq!(types, vec!["EVENT", "AUDIT_LOG"]);
        assert!(written_mail(rig.db.pool()).await.unwrap().is_empty());
        assert_eq!(mail_count(&rig.metrics, &rig.invoice_type), 1.0);

        let logs = capture.text();
        assert!(logs.contains("mail not sent (mail.driver=log)"), "{logs}");
        assert!(logs.contains("to=zoe@example.com"), "{logs}");
        assert!(logs.contains("cc=accounts@example.com"), "{logs}");
        assert!(logs.contains("Invoice INV-9"), "{logs}");
        assert!(logs.contains("https://app.example.com/s/abc"), "{logs}");
        assert!(logs.contains("html_bytes=29"), "{logs}");
        assert!(
            !logs.contains("<p>"),
            "HTML body must not be logged: {logs}"
        );
    }

    #[tokio::test]
    async fn send_commits_or_rolls_back_with_callers_tx_and_send_alone_commits() {
        let rig = build_rig(&[("APP_ENV", "test"), ("MAIL_DRIVER", "platform")]).await;
        let inv_mail = Mail::builder(rig.invoice_type.clone())
            .to(Address::new("zoe@example.com"))
            .subject("Invoice")
            .text("Hello")
            .build()
            .unwrap();
        let cx = Context::new(ClientId::new("acme").unwrap());

        // Rollback caller's tx -> no row persists.
        let mut tx = rig.db.begin_read_committed().await.unwrap();
        rig.mails
            .send(&mut tx, &cx, inv_mail.clone())
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        assert!(written_mail(rig.db.pool()).await.unwrap().is_empty());

        // Commit caller's tx -> 1 row persists.
        let mut tx = rig.db.begin_read_committed().await.unwrap();
        rig.mails
            .send(&mut tx, &cx, inv_mail.clone())
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(written_mail(rig.db.pool()).await.unwrap().len(), 1);

        // send_alone for platform client -> client_id = "_platform", clientCode absent.
        let platform_cx = Context::new(ClientId::platform());
        rig.mails.send_alone(&platform_cx, inv_mail).await.unwrap();
        let rows = written_mail(rig.db.pool()).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].client_id, "_platform");
        assert!(rows[1].item.client_code.is_none());
    }

    #[tokio::test]
    async fn send_alone_with_log_driver_writes_nothing() {
        let rig = build_rig(&[("APP_ENV", "test"), ("MAIL_DRIVER", "log")]).await;
        let inv_mail = Mail::builder(rig.invoice_type.clone())
            .to(Address::new("zoe@example.com"))
            .subject("Invoice")
            .text("Hello")
            .build()
            .unwrap();
        let cx = Context::new(ClientId::new("acme").unwrap());
        rig.mails.send_alone(&cx, inv_mail).await.unwrap();
        assert!(written_mail(rig.db.pool()).await.unwrap().is_empty());
        assert_eq!(mail_count(&rig.metrics, &rig.invoice_type), 1.0);
    }

    #[tokio::test]
    async fn foreign_declared_type_is_refused_by_other_mails_instance() {
        let rig = build_rig(&[("APP_ENV", "test"), ("MAIL_DRIVER", "log")]).await;
        // Declare a different MailType on a separate AppBuilder.
        let other_type = MailType::new("test:billing:invoice:other", "Other", "");
        let mut app2 = AppBuilder::new(AppName::of("test"))
            .environment(Environment::from_pairs([("APP_ENV", "test")]));
        let _d2 = app2.module(MailModule::new([other_type.clone()]));
        let msg = Mail::builder(other_type)
            .to(Address::new("zoe@example.com"))
            .subject("Hi")
            .text("Body")
            .build()
            .unwrap();

        let cx = Context::new(ClientId::new("acme").unwrap());
        let err = rig.mails.mail(&cx, msg).unwrap_err();
        match err {
            MailError::InvalidMessage(ie) => {
                assert_eq!(ie.reason(), InvalidMessageReason::TypeNotDeclared);
            }
            MailError::Outbox(_)
            | MailError::Refused(_)
            | MailError::Send(_)
            | MailError::Expired => {
                panic!("expected InvalidMessage(TypeNotDeclared)")
            }
        }
    }

    #[tokio::test]
    async fn driver_defaults_and_startup_validation_problems() {
        let db = fresh_outbox_db().await;

        // Default driver by APP_ENV: local/test -> log; production/staging -> platform.
        for (env, expected) in [
            ("local", MailDriver::Log),
            ("test", MailDriver::Log),
            ("production", MailDriver::Platform),
            ("staging", MailDriver::Platform),
        ] {
            let t = MailType::new("test:billing:invoice:issued", "Issued", "");
            let mut app = AppBuilder::new(AppName::of("test"))
                .environment(Environment::from_pairs([("APP_ENV", env)]));
            app.module(OutboxModule);
            let decl = app.module(MailModule::new([t]));
            let configured = app.configure().await.unwrap();
            let db_c = db.clone();
            configured
                .build(async move |boot| {
                    let mails = decl.build(boot, Some(&db_c), MailBuildOptions::default())?;
                    assert_eq!(mails.driver(), expected, "APP_ENV={env}");
                    Ok(())
                })
                .await
                .unwrap();
        }

        // Refusal of mail.driver=log outside local/test.
        {
            let t = MailType::new("test:billing:invoice:issued", "Issued", "");
            let mut app =
                AppBuilder::new(AppName::of("test")).environment(Environment::from_pairs([
                    ("APP_ENV", "production"),
                    ("MAIL_DRIVER", "log"),
                ]));
            app.module(OutboxModule);
            let decl = app.module(MailModule::new([t]));
            let configured = app.configure().await.unwrap();
            let db_c = db.clone();
            let err = configured
                .build(async move |boot| {
                    let _ = decl.build(boot, Some(&db_c), MailBuildOptions::default())?;
                    Ok(())
                })
                .await
                .unwrap_err();
            let msg = err.to_string();
            assert!(msg.contains("mail.driver"), "{msg}");
            assert!(
                msg.contains(
                    "log is allowed only when APP_ENV is local or test (it is 'production')"
                ),
                "{msg}"
            );
        }

        // Platform driver without OutboxModule or Db is refused.
        {
            let t = MailType::new("test:billing:invoice:issued", "Issued", "");
            let mut app =
                AppBuilder::new(AppName::of("test")).environment(Environment::from_pairs([
                    ("APP_ENV", "test"),
                    ("MAIL_DRIVER", "platform"),
                ]));
            let decl = app.module(MailModule::new([t]));
            let configured = app.configure().await.unwrap();
            let err = configured
                .build(async move |boot| {
                    let _ = decl.build(boot, None, MailBuildOptions::default())?;
                    Ok(())
                })
                .await
                .unwrap_err();
            let msg = err.to_string();
            assert!(msg.contains("OutboxModule"), "{msg}");
        }

        // Multiple malformed / foreign / duplicate types are all reported together.
        {
            let valid = MailType::new("test:billing:invoice:issued", "Issued", "");
            let dup = MailType::new("test:billing:invoice:issued", "Twice", "");
            let types = vec![
                MailType::new("test:billing:invoice", "Three segments", ""),
                MailType::new("Test:billing:invoice:issued", "Capital", ""),
                MailType::new("orders:billing:invoice:issued", "Another app", ""),
                MailType::new("test:billing:invoice:blank", "   ", ""),
                MailType::new("test:billing:invoice:long", "Long", "")
                    .with_repeat_window(SignedDuration::from_hours(25)),
                MailType::new("test:billing:invoice:neg", "Negative", "")
                    .with_repeat_window(SignedDuration::from_secs(-1)),
                valid,
                dup,
            ];
            let mut app = AppBuilder::new(AppName::of("test"))
                .environment(Environment::from_pairs([("APP_ENV", "test")]));
            let decl = app.module(MailModule::new(types));
            let configured = app.configure().await.unwrap();
            let err = configured
                .build(async move |boot| {
                    let _ = decl.build(boot, None, MailBuildOptions::default())?;
                    Ok(())
                })
                .await
                .unwrap_err();
            let msg = err.to_string();
            for expected in [
                "four segments",
                "start with the application's code 'test'",
                "the name is blank",
                "repeat window must be 0 (off) to 24h",
                "two message types have the code 'test:billing:invoice:issued'",
            ] {
                assert!(msg.contains(expected), "missing {expected:?} in:\n{msg}");
            }
        }

        // MailBuildOptions::application overrides boot.name().
        {
            let t = MailType::new("test:billing:invoice:issued", "Issued", "");
            let mut app = AppBuilder::new(AppName::of("test"))
                .environment(Environment::from_pairs([("APP_ENV", "test")]));
            let decl = app.module(MailModule::new([t]));
            let configured = app.configure().await.unwrap();
            let err = configured
                .build(async move |boot| {
                    let opts = MailBuildOptions::default()
                        .application(ApplicationCode::new("billing").unwrap());
                    let _ = decl.build(boot, None, opts)?;
                    Ok(())
                })
                .await
                .unwrap_err();
            assert!(
                err.to_string()
                    .contains("start with the application's code 'billing'"),
                "{err}"
            );
        }
    }
}

#[test]
fn mail_type_sync_definitions_and_application_check() {
    let t1 = MailType::new(
        "orders:billing:invoice:issued",
        "Invoice issued",
        "Sent to the customer when an invoice is issued.",
    )
    .with_repeat_window(SignedDuration::from_hours(1));
    let t2 = MailType::new("orders:auth:session:sign-in-code", "Sign-in code", "")
        .with_repeat_window(SignedDuration::ZERO);
    let t3 = MailType::new("orders:billing:receipt:sent", "Receipt sent", "");

    assert_eq!(t3.effective_repeat_window(), DEFAULT_REPEAT_WINDOW);
    assert_eq!(t3.repeat_window(), None);

    let mut app = AppBuilder::new(AppName::of("orders"))
        .environment(Environment::from_pairs([("APP_ENV", "test")]));
    let decl = app.module(MailModule::new([t1, t2, t3]));
    let sync = decl.mail_type_definitions();
    let json_val: Value = serde_json::to_value(&sync).unwrap();
    assert_eq!(
        json_val,
        json!({
            "mailTypes": [
                {
                    "code": "orders:billing:invoice:issued",
                    "name": "Invoice issued",
                    "description": "Sent to the customer when an invoice is issued.",
                    "repeatWindowSeconds": 3600
                },
                {
                    "code": "orders:auth:session:sign-in-code",
                    "name": "Sign-in code",
                    "repeatWindowSeconds": 0
                },
                {
                    "code": "orders:billing:receipt:sent",
                    "name": "Receipt sent",
                    "repeatWindowSeconds": 600
                }
            ]
        })
    );

    let orders_code = ApplicationCode::new("orders").unwrap();
    assert_eq!(
        mail_type_sync_path(&orders_code),
        "/api/applications/orders/mail-types/sync"
    );
    assert!(check_mail_types_for_application(decl.types(), &orders_code).is_empty());

    let billing_code = ApplicationCode::new("billing").unwrap();
    let problems = check_mail_types_for_application(decl.types(), &billing_code);
    assert_eq!(problems.len(), 3);
    assert!(problems[0].message().contains("'billing'"));
}

#[test]
fn mail_outcome_debug_redacts_recipient_and_unknown_drop_reason_preserved() {
    let delivery = MailDeliveryOutcome {
        message_id: "0ABCDEFGHJKM1".to_owned(),
        mail_type: "orders:billing:invoice:issued".to_owned(),
        reference: Some("invoice:inv_7".to_owned()),
        client_code: Some("acme".to_owned()),
        recipient: "secret-person@example.com".to_owned(),
    };
    let debug_text = format!("{delivery:?}");
    assert!(
        !debug_text.contains("secret-person@example.com"),
        "{debug_text}"
    );
    assert!(debug_text.contains("[redacted]"), "{debug_text}");

    let dropped = MailOutcome::parse(
        MAIL_DROPPED_EVENT,
        &json!({
            "messageId": "m1",
            "type": "orders:billing:invoice:issued",
            "recipient": "zoe@example.com",
            "reason": "FUTURE_PLATFORM_REASON"
        }),
    )
    .unwrap()
    .unwrap();
    assert_eq!(dropped.known_drop_reason(), None);

    let known = MailOutcome::parse(
        MAIL_DROPPED_EVENT,
        &json!({
            "messageId": "m1",
            "type": "orders:billing:invoice:issued",
            "recipient": "zoe@example.com",
            "reason": "SUPPRESSED"
        }),
    )
    .unwrap()
    .unwrap();
    assert_eq!(known.known_drop_reason(), Some(MailDropReason::Suppressed));

    // Unknown event type returns Ok(None).
    assert_eq!(
        MailOutcome::parse("platform:mail:delivery:opened", &json!({"messageId": "m1"})).unwrap(),
        None
    );

    // Wrong field type returns Err without leaking values.
    let err = MailOutcome::parse(
        MAIL_BOUNCED_EVENT,
        &json!({
            "messageId": "m1",
            "type": "orders:billing:invoice:issued",
            "recipient": "secret@example.com",
            "permanent": "yes"
        }),
    )
    .unwrap_err();
    assert!(!err.to_string().contains("secret@example.com"));
}

#[tokio::test]
async fn mail_outcomes_receiver_delivers_typed_outcomes_rejects_bad_and_acks_unknown() {
    let now = Timestamp::from_second(1_765_000_000).unwrap();
    let clock = Arc::new(FixedClock::at(now));
    let secret = "test-signing-secret";
    let receivers = Arc::new(Receivers::new(ReceiverConfig {
        prefix: "/fc".to_owned(),
        subscription_target_base_url: Some("https://orders.example.com".to_owned()),
        application: ApplicationCode::new("orders").unwrap(),
        gate: SignatureGate::new(Some(Secret::new(secret)), None, true, clock),
        principal: Arc::new(|| Box::pin(async { Ok(PrincipalId::new("svc_orders").unwrap()) })),
        dispatch_timeout: Duration::from_secs(5),
        job_default_timeout: Duration::from_secs(5),
        job_lock_lease: Duration::from_secs(30),
        completion_retry_delay: Duration::from_millis(10),
        lock: None,
        completion_reporter: None,
    }));

    let seen: Arc<Mutex<Vec<(String, String, MailOutcome)>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_c = Arc::clone(&seen);
    on_mail_outcomes(
        &receivers,
        MAIL_OUTCOMES_ENDPOINT,
        Arc::new(move |ctx, meta, outcome| {
            let seen_c = Arc::clone(&seen_c);
            Box::pin(async move {
                seen_c.lock().unwrap().push((
                    ctx.client().as_str().to_owned(),
                    meta.job_id,
                    outcome,
                ));
                Ok(DispatchResult::Ack)
            })
        }),
    )
    .unwrap();

    // Registering twice on the same endpoint is refused.
    let dup_err = on_mail_outcomes(
        &receivers,
        MAIL_OUTCOMES_ENDPOINT,
        Arc::new(|_, _, _| Box::pin(async { Ok(DispatchResult::Ack) })),
    )
    .unwrap_err();
    assert!(dup_err.contains("duplicate"), "{dup_err}");

    let mut router = Router::new();
    receivers.mount(&mut router);
    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    let delivery = MailDeliveryOutcome {
        message_id: "0ABCDEFGHJKM1".to_owned(),
        mail_type: "orders:billing:invoice:issued".to_owned(),
        reference: Some("invoice:inv_7".to_owned()),
        client_code: Some("acme".to_owned()),
        recipient: "zoe@example.com".to_owned(),
    };
    let outcomes = [
        MailOutcome::Sent(delivery.clone()),
        MailOutcome::Delivered(delivery.clone()),
        MailOutcome::Bounced {
            delivery: delivery.clone(),
            permanent: true,
        },
        MailOutcome::Complained(delivery.clone()),
        MailOutcome::Dropped {
            delivery,
            reason: MailDropReason::RecipientLimited.as_str().to_owned(),
        },
        MailOutcome::TypePaused {
            mail_type: "orders:billing:invoice:issued".to_owned(),
            client_code: Some("acme".to_owned()),
        },
        MailOutcome::TypeResumed {
            mail_type: "orders:billing:invoice:issued".to_owned(),
            client_code: None,
        },
    ];

    for (i, outcome) in outcomes.iter().enumerate() {
        let job_id = format!("dj_{i}");
        let td = mail_outcome_delivery(&job_id, Some("acme"), outcome).unwrap();
        let res = deliver_to(&client, secret, now, MAIL_OUTCOMES_ENDPOINT, &td)
            .await
            .unwrap();
        assert_eq!(res.status, StatusCode::OK, "{outcome:?}");
        assert_eq!(res.text(), r#"{"ack":true}"#);
    }

    let recorded = seen.lock().unwrap().clone();
    assert_eq!(recorded.len(), outcomes.len());
    for (i, (client_code, job_id, got)) in recorded.iter().enumerate() {
        assert_eq!(client_code, "acme");
        assert_eq!(job_id, &format!("dj_{i}"));
        assert_eq!(got, &outcomes[i]);
    }

    // Malformed outcome -> 422 Reject, handler not called.
    let bad = TestDelivery {
        job_id: "dj_bad".to_owned(),
        event_type: MAIL_BOUNCED_EVENT.to_owned(),
        client_header: Some("clt_acme:acme".to_owned()),
        body: json!({
            "id": "dj_bad",
            "type": MAIL_BOUNCED_EVENT,
            "attemptNumber": 1,
            "data": {"messageId": "m1", "type": "t", "recipient": "zoe@example.com", "permanent": "yes"}
        })
        .to_string(),
    };
    let res = deliver_to(&client, secret, now, MAIL_OUTCOMES_ENDPOINT, &bad)
        .await
        .unwrap();
    assert_eq!(res.status, StatusCode::UNPROCESSABLE_ENTITY);

    // Unknown outcome event type -> 200 Ack, handler not called.
    let unknown = TestDelivery {
        job_id: "dj_new".to_owned(),
        event_type: "platform:mail:delivery:opened".to_owned(),
        client_header: Some("clt_acme:acme".to_owned()),
        body: json!({
            "id": "dj_new",
            "type": "platform:mail:delivery:opened",
            "attemptNumber": 1,
            "data": {"messageId": "m1"}
        })
        .to_string(),
    };
    let res = deliver_to(&client, secret, now, MAIL_OUTCOMES_ENDPOINT, &unknown)
        .await
        .unwrap();
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(res.text(), r#"{"ack":true}"#);
    assert_eq!(seen.lock().unwrap().len(), outcomes.len());

    // Verify subscription metadata & dot-to-dash naming.
    let sub = mail_outcomes_subscription("/fc", MAIL_OUTCOMES_ENDPOINT);
    assert_eq!(sub.code, "mail-outcomes");
    assert_eq!(sub.target, "/fc/dispatch/mail-outcomes");
    assert_eq!(sub.event_types.len(), 7);
    assert_eq!(
        sub.event_types,
        vec![
            MAIL_SENT_EVENT,
            MAIL_DELIVERED_EVENT,
            MAIL_BOUNCED_EVENT,
            MAIL_COMPLAINED_EVENT,
            MAIL_DROPPED_EVENT,
            MAIL_TYPE_PAUSED_EVENT,
            MAIL_TYPE_RESUMED_EVENT,
        ]
    );
    assert_eq!(MAIL_OUTCOME_EVENTS.len(), 7);
    assert_eq!(
        mail_outcomes_subscription_code("notices.mail"),
        "mail-outcomes-notices-mail"
    );
}
