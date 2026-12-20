//! Declared job types (write-path contract section 7b, flowcatalyst contract section 4): the
//! receivers' side, and the list.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_core::{ApplicationCode, FixedClock, PrincipalId, Secret};
use seroni_http::{DispatcherConfig, Router, TestClient, TestResponse};
use seroni_logres::{
    CatalogConfig, Definitions, DispatchResult, JobDelivery, JobTypeEntry, ReceiverConfig,
    Receivers, SignatureGate, TestDelivery, deliver_to,
};
use seroni_usecase::JobType;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportRequest {
    invoice_id: String,
    copies: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reminder {
    order_id: String,
}

const EXPORT: JobType<ExportRequest> = JobType::of("orders:billing:export");
const REMINDER: JobType<Reminder> = JobType::of("orders:sales:payment-reminder");
/// A job type of another application, received here.
const SYNC: JobType<Reminder> = JobType::of("billing:invoices:sync");
/// The code of `EXPORT` with another payload type.
const EXPORT_OTHER: JobType<Reminder> = JobType::of("orders:billing:export");

const SECRET: &str = "whsec-job-types";

fn now() -> Timestamp {
    "2026-12-18T10:00:00Z".parse().unwrap()
}

fn receivers() -> Arc<Receivers> {
    Arc::new(Receivers::new(ReceiverConfig {
        prefix: "/fc".to_owned(),
        subscription_target_base_url: Some("https://orders.example.com".to_owned()),
        application: ApplicationCode::try_from("orders").unwrap(),
        gate: SignatureGate::new(
            Some(Secret::new(SECRET.to_owned())),
            None,
            true,
            Arc::new(FixedClock::at(now())),
        ),
        principal: Arc::new(|| {
            Box::pin(async { Ok(PrincipalId::try_from("prn_0FAKEAPPSVC01").unwrap()) })
        }),
        dispatch_timeout: Duration::from_secs(2),
        job_default_timeout: Duration::from_secs(2),
        job_lock_lease: Duration::from_secs(10),
        completion_retry_delay: Duration::from_millis(5),
        lock: None,
        completion_reporter: None,
    }))
}

fn client(recv: &Arc<Receivers>) -> TestClient {
    let mut router = Router::new();
    recv.mount(&mut router);
    TestClient::new(router.build(DispatcherConfig::default()).unwrap())
}

/// The batch item the writer makes of `job` (the fields the receiver reads), delivered as the
/// platform would.
fn batch_item(code: &str, target: &str, payload: &impl Serialize) -> TestDelivery {
    let item = serde_json::json!({
        "id": "job-1",
        "kind": "TASK",
        "code": code,
        "source": "orders",
        "targetUrl": target,
        "payload": serde_json::to_string(payload).unwrap(),
        "payloadContentType": "application/json",
        "dataOnly": false,
        "correlationId": "corr-1",
        "clientCode": "acme",
    });
    TestDelivery::of_job(&item.to_string()).unwrap()
}

/// A delivery whose data is `data` (any JSON text), of event type `code`.
fn raw_delivery(code: &str, data: &str) -> TestDelivery {
    TestDelivery {
        job_id: "job-2".to_owned(),
        event_type: code.to_owned(),
        client_header: None,
        body: format!(r#"{{"id":"job-2","type":"{code}","attemptNumber":1,"data":{data}}}"#),
    }
}

async fn deliver(client: &TestClient, endpoint: &str, d: &TestDelivery) -> TestResponse {
    deliver_to(client, SECRET, now(), endpoint, d)
        .await
        .unwrap()
}

type Seen<T> = Arc<Mutex<Vec<(String, Option<T>)>>>;

fn recording<T: Clone + Send + 'static>(seen: &Seen<T>) -> seroni_logres::JobTypeHandler<T> {
    let seen = Arc::clone(seen);
    Arc::new(move |ctx, d: JobDelivery<T>| {
        let seen = Arc::clone(&seen);
        Box::pin(async move {
            seen.lock()
                .unwrap()
                .push((ctx.client().as_str().to_owned(), d.data));
            Ok(DispatchResult::Ack)
        })
    })
}

fn ack<T: Send + 'static>() -> seroni_logres::JobTypeHandler<T> {
    Arc::new(|_, _| Box::pin(async { Ok(DispatchResult::Ack) }))
}

#[tokio::test]
async fn on_job_delivers_the_typed_payload_the_sender_wrote() {
    let recv = receivers();
    let exports: Seen<ExportRequest> = Arc::default();
    let reminders: Seen<Reminder> = Arc::default();
    recv.on_job(&EXPORT, recording(&exports)).unwrap();
    recv.on_job_named("reminders", &REMINDER, recording(&reminders))
        .unwrap();
    let client = client(&recv);

    let export = ExportRequest {
        invoice_id: "inv_9".to_owned(),
        copies: 2,
    };
    // the job a job type makes, and what the receiver is given of it
    let job = EXPORT
        .job(&recv.dispatch_target("").unwrap(), &export)
        .build()
        .unwrap();
    assert_eq!(job.message_group(), None);
    let resp = deliver(
        &client,
        "",
        &batch_item(EXPORT.code(), &recv.dispatch_target("").unwrap(), &export),
    )
    .await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, r#"{"ack":true}"#);

    let reminder = Reminder {
        order_id: "ord_20".to_owned(),
    };
    let resp = deliver(
        &client,
        "reminders",
        &batch_item(
            REMINDER.code(),
            &recv.dispatch_target("reminders").unwrap(),
            &reminder,
        ),
    )
    .await;
    assert_eq!(resp.status, 200);

    assert_eq!(
        *exports.lock().unwrap(),
        [("acme".to_owned(), Some(export))]
    );
    assert_eq!(
        *reminders.lock().unwrap(),
        [("acme".to_owned(), Some(reminder))]
    );
}

#[tokio::test]
async fn a_job_type_is_received_by_exactly_its_code() {
    let recv = receivers();
    let seen: Seen<ExportRequest> = Arc::default();
    recv.on_job(&EXPORT, recording(&seen)).unwrap();
    recv.on_job_named("reminders", &REMINDER, ack()).unwrap();
    let client = client(&recv);
    let data = r#"{"invoiceId":"inv_9","copies":1}"#;
    // not a longer code, not a prefix, not the code on another endpoint, not a family member
    for (endpoint, code) in [
        ("", "orders:billing:export:again"),
        ("", "orders:billing"),
        ("", "orders:billing:other"),
        ("reminders", EXPORT.code()),
    ] {
        let resp = deliver(&client, endpoint, &raw_delivery(code, data)).await;
        assert_eq!(resp.status, 422, "{code} on '{endpoint}'");
        assert!(
            String::from_utf8_lossy(&resp.body).contains("no handler"),
            "{code} on '{endpoint}': {}",
            String::from_utf8_lossy(&resp.body)
        );
    }
    assert!(seen.lock().unwrap().is_empty());
    let resp = deliver(&client, "", &raw_delivery(EXPORT.code(), data)).await;
    assert_eq!(resp.status, 200);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

/// Data of another shape is answered as a handler that decodes its data itself answers it with the
/// text of the contract: the same status, outcome header and body (Rust has no typed pattern
/// handler, so the comparison is with one written out with `on_dispatch`).
#[tokio::test]
async fn a_job_of_another_shape_is_rejected_and_the_handler_does_not_run() {
    let typed = receivers();
    let ran: Seen<ExportRequest> = Arc::default();
    typed.on_job(&EXPORT, recording(&ran)).unwrap();

    let plain = receivers();
    plain
        .on_dispatch(
            EXPORT.code(),
            Arc::new(|_, d| {
                Box::pin(async move {
                    match d.data.map(serde_json::from_value::<ExportRequest>) {
                        Some(Err(_)) => Ok(DispatchResult::Reject(format!(
                            "the data of {} does not decode into {}",
                            d.meta.event_type,
                            EXPORT.payload_type()
                        ))),
                        Some(Ok(_)) | None => Ok(DispatchResult::Ack),
                    }
                })
            }),
        )
        .unwrap();

    for data in [
        r#"{"invoiceId":7,"copies":"two"}"#,
        r#"{"invoiceId":"inv_9","copies":1,"extra":true}"#,
        r#""a string""#,
        "[1,2]",
    ] {
        let d = raw_delivery(EXPORT.code(), data);
        let a = deliver(&client(&typed), "", &d).await;
        let b = deliver(&client(&plain), "", &d).await;
        assert_eq!(a.status, 422, "{data}");
        assert_eq!(a.header("FlowCatalyst-Outcome"), Some("reject"), "{data}");
        let body = String::from_utf8_lossy(&a.body).into_owned();
        assert!(
            body.contains("the data of orders:billing:export does not decode into")
                && body.contains("ExportRequest"),
            "{body}"
        );
        assert_eq!(a.status, b.status, "{data}");
        assert_eq!(a.body, b.body, "{data}");
        assert_eq!(
            a.header("FlowCatalyst-Outcome"),
            b.header("FlowCatalyst-Outcome"),
            "{data}"
        );
    }
    assert!(ran.lock().unwrap().is_empty(), "a handler ran");
}

#[tokio::test]
async fn a_delivery_without_data_reaches_the_handler_as_none() {
    let recv = receivers();
    let seen: Seen<ExportRequest> = Arc::default();
    recv.on_job(&EXPORT, recording(&seen)).unwrap();
    let body = r#"{"id":"job-3","type":"orders:billing:export","attemptNumber":1}"#;
    let d = TestDelivery {
        job_id: "job-3".to_owned(),
        event_type: EXPORT.code().to_owned(),
        client_header: None,
        body: body.to_owned(),
    };
    let resp = deliver(&client(&recv), "", &d).await;
    assert_eq!(resp.status, 200);
    assert_eq!(*seen.lock().unwrap(), [("_platform".to_owned(), None)]);
}

fn definitions(declare: impl FnOnce(&mut Definitions)) -> Result<seroni_logres::Catalog, String> {
    let mut defs = Definitions::new();
    declare(&mut defs);
    defs.catalog(
        &ApplicationCode::try_from("orders").unwrap(),
        &CatalogConfig::default(),
    )
    .map_err(|ps| {
        ps.iter()
            .map(|p| p.message().to_owned())
            .collect::<Vec<_>>()
            .join("\n")
    })
}

#[test]
fn a_job_type_code_has_one_payload_type() {
    // declared twice
    let err = definitions(|d| {
        d.module("billing").job_type(&EXPORT);
        d.module("exports").job_type(&EXPORT);
    })
    .unwrap_err();
    assert!(
        err.contains("duplicate job type, already declared by module 'billing'"),
        "{err}"
    );

    // declared and then received with another payload type
    let recv = receivers();
    let cat = definitions(|d| {
        d.module("billing").job_type(&EXPORT);
    })
    .unwrap();
    recv.declare_job_types(&cat).unwrap();
    let err = recv.on_job(&EXPORT_OTHER, ack()).unwrap_err();
    assert!(
        err.contains(
            "job type 'orders:billing:export' is declared by module 'billing' with payload"
        ) && err.contains("ExportRequest")
            && err.contains("and cannot be received with payload")
            && err.contains("Reminder"),
        "{err}"
    );
    // the same type is fine, and it is listed once
    recv.on_job(&EXPORT, ack()).unwrap();

    // received on two endpoints with two payload types
    let recv = receivers();
    recv.on_job(&EXPORT, ack()).unwrap();
    let err = recv
        .on_job_named("exports", &EXPORT_OTHER, ack())
        .unwrap_err();
    assert!(
        err.contains("is received on the default endpoint with payload")
            && err.contains("ExportRequest"),
        "{err}"
    );
    assert_eq!(recv.job_types().len(), 1);
    assert_eq!(recv.job_types()[0].endpoints, [""]);

    // received twice on one endpoint
    let recv = receivers();
    recv.on_job(&EXPORT, ack()).unwrap();
    let err = recv.on_job(&EXPORT, ack()).unwrap_err();
    assert_eq!(err, "duplicate dispatch pattern 'orders:billing:export'");
    // and an exact pattern registration of the same code is a duplicate either way
    let err = recv
        .on_dispatch(
            EXPORT.code(),
            Arc::new(|_, _| Box::pin(async { Ok(DispatchResult::Ack) })),
        )
        .unwrap_err();
    assert_eq!(err, "duplicate dispatch pattern 'orders:billing:export'");
    // the failed registrations leave the list as it was
    assert_eq!(recv.job_types().len(), 1);
    assert_eq!(recv.job_types()[0].endpoints, [""]);
}

#[test]
fn the_same_job_type_may_be_received_on_several_endpoints() {
    let recv = receivers();
    recv.on_job(&SYNC, ack()).unwrap();
    recv.on_job_named("sync", &SYNC, ack()).unwrap();
    assert_eq!(recv.job_types()[0].endpoints, ["", "sync"]);
}

#[test]
fn a_declared_job_type_must_be_the_applications() {
    let err = definitions(|d| {
        d.module("billing").job_type(&SYNC).job_type(&EXPORT);
    })
    .unwrap_err();
    assert_eq!(
        err,
        "job type code must start with the application 'orders': the platform creates a job only under the code of the application that sends it"
    );
    // a named malformed endpoint is refused as on_dispatch_named refuses it
    assert!(
        receivers()
            .on_job_named("Bad Name", &EXPORT, ack())
            .is_err()
    );
}

/// The list holds what the application gave the module: the job types its definitions declare
/// (sent) and those its receivers take, one entry per code, sorted by code. A type that was never
/// given to either is not listed (nothing is found by scanning).
#[test]
fn the_job_types_are_listed() {
    const NEVER_GIVEN: JobType<Reminder> = JobType::of("orders:never:given");
    let recv = receivers();
    let cat = definitions(|d| {
        d.module("sales").job_type(&REMINDER);
        d.module("billing").job_type(&EXPORT);
    })
    .unwrap();
    assert_eq!(
        cat.job_types()
            .iter()
            .map(|j| (j.code.as_str(), j.module.as_str()))
            .collect::<Vec<_>>(),
        [
            ("orders:sales:payment-reminder", "sales"),
            ("orders:billing:export", "billing")
        ]
    );
    recv.declare_job_types(&cat).unwrap();
    recv.on_job_named("reminders", &REMINDER, ack()).unwrap();
    recv.on_job_named("sync", &SYNC, ack()).unwrap();
    recv.on_job(&SYNC, ack()).unwrap();

    let entry = |code: &str, payload: &str, module: &str, endpoints: &[&str]| JobTypeEntry {
        code: code.to_owned(),
        payload_type: payload.to_owned(),
        module: module.to_owned(),
        endpoints: endpoints.iter().map(|e| (*e).to_owned()).collect(),
    };
    assert_eq!(
        recv.job_types(),
        [
            entry(
                "billing:invoices:sync",
                REMINDER.payload_type(),
                "",
                &["", "sync"]
            ),
            entry(
                "orders:billing:export",
                EXPORT.payload_type(),
                "billing",
                &[]
            ),
            entry(
                "orders:sales:payment-reminder",
                REMINDER.payload_type(),
                "sales",
                &["reminders"]
            ),
        ]
    );
    assert!(REMINDER.payload_type().ends_with("Reminder"));
    assert!(
        recv.job_types()
            .iter()
            .all(|e| e.code != NEVER_GIVEN.code())
    );
}
