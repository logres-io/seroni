//! Structured log correlation helpers (`docs/contracts/tracing.md` §9).

use std::collections::BTreeMap;

use seroni_core::Context;

use crate::span::current;

/// Collects structured log correlation fields from the current task-local active span and an
/// optional [`Context`]: `trace_id`, `span_id`, `client`, `subject`, `correlation_id` (plus
/// `principal_kind`, `application`, `causation_id`, `execution_id` when present).
///
/// Never includes secrets, credentials, emails, or display names (`subject_name`).
#[must_use]
pub fn log_fields(ctx: Option<&Context>) -> BTreeMap<&'static str, String> {
    let mut fields = BTreeMap::new();
    if let Some(sc) = current() {
        fields.insert("trace_id", sc.trace_id.to_hex());
        fields.insert("span_id", sc.span_id.to_hex());
    }
    if let Some(cx) = ctx {
        fields.insert("client", cx.client().as_str().to_owned());
        fields.insert("correlation_id", cx.correlation().as_str().to_owned());
        if let Some(principal) = cx.principal() {
            fields.insert("subject", principal.as_str().to_owned());
        }
        if let Some(kind) = cx.principal_kind() {
            fields.insert("principal_kind", kind.as_str().to_owned());
        }
        if let Some(app) = cx.application() {
            fields.insert("application", app.as_str().to_owned());
        }
        if let Some(causation) = cx.causation() {
            fields.insert("causation_id", causation.as_str().to_owned());
        }
        if let Some(execution) = cx.execution() {
            fields.insert("execution_id", execution.as_str().to_owned());
        }
    }
    fields
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use jiff::Timestamp;
    use seroni_core::{
        ApplicationCode, CausationId, ClientId, CorrelationId, ExecutionId, FixedClock,
        PrincipalId, PrincipalKind,
    };

    use super::*;
    use crate::span::SpanKind;
    use crate::tracer::{RootOptions, Tracer};

    #[tokio::test]
    async fn log_fields_include_trace_and_context_without_display_name() {
        let clock = Arc::new(FixedClock::at(
            Timestamp::from_second(1_700_000_000).unwrap(),
        ));
        let tracer = Tracer::noop(clock);

        let cx = Context::new(ClientId::new("acme").unwrap())
            .with_principal_of_kind(PrincipalId::new("usr_123").unwrap(), PrincipalKind::User)
            .with_subject_name("Ada Lovelace")
            .with_application(ApplicationCode::new("orders").unwrap())
            .with_correlation(CorrelationId::new("corr-1").unwrap())
            .with_causation(CausationId::new("evt-1").unwrap())
            .with_execution(ExecutionId::new("exec-1").unwrap());

        // Outside a trace: no trace_id/span_id, context fields present, no subject_name.
        let outside = log_fields(Some(&cx));
        assert!(!outside.contains_key("trace_id"));
        assert!(!outside.contains_key("span_id"));
        assert_eq!(outside.get("client").map(String::as_str), Some("acme"));
        assert_eq!(outside.get("subject").map(String::as_str), Some("usr_123"));
        assert_eq!(
            outside.get("correlation_id").map(String::as_str),
            Some("corr-1")
        );
        assert!(outside.values().all(|v| !v.contains("Ada")));

        // Inside a trace: trace_id and span_id included.
        tracer
            .in_root(SpanKind::Server, "GET /orders", RootOptions::new(), async {
                let sc = current().unwrap();
                let inside = log_fields(Some(&cx));
                assert_eq!(inside.get("trace_id"), Some(&sc.trace_id.to_hex()));
                assert_eq!(inside.get("span_id"), Some(&sc.span_id.to_hex()));
                assert_eq!(inside.get("client").map(String::as_str), Some("acme"));
                assert_eq!(inside.get("subject").map(String::as_str), Some("usr_123"));
                assert_eq!(
                    inside.get("correlation_id").map(String::as_str),
                    Some("corr-1")
                );
            })
            .await;
    }
}
