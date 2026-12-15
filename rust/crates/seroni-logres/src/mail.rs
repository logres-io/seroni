//! FlowCatalyst named dispatch receiver integration for [`seroni_mail`] delivery outcomes
//! (`docs/contracts/mail.md` §9).

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{Map, Value};
use seroni_core::{BoxFuture, ClientId, Context};
use seroni_mail::{MAIL_OUTCOME_PATTERN, MailOutcome};

use crate::receivers::{Delivery, DeliveryMeta, DispatchResult, Receivers, TestDelivery};

/// Async handler for decoded [`MailOutcome`] events (mail contract section 9).
///
/// Deliveries are at-least-once: wrap side effects in [`crate::claim_once`].
/// Never log the recipient address in clear.
pub type MailOutcomeHandler = Arc<
    dyn Fn(Context, DeliveryMeta, MailOutcome) -> BoxFuture<'static, Result<DispatchResult, String>>
        + Send
        + Sync,
>;

/// Registers a typed mail-outcome handler on `receivers` at named dispatch endpoint `endpoint`
/// for pattern [`MAIL_OUTCOME_PATTERN`] (`platform:mail:*`).
///
/// # Errors
///
/// Returns an error when `endpoint` is malformed or `platform:mail:*` is already registered on
/// `endpoint`.
pub fn on_mail_outcomes(
    receivers: &Receivers,
    endpoint: &str,
    handler: MailOutcomeHandler,
) -> Result<(), String> {
    receivers.on_dispatch_named(
        endpoint,
        MAIL_OUTCOME_PATTERN,
        Arc::new(move |ctx: Context, delivery: Delivery| {
            let handler = Arc::clone(&handler);
            Box::pin(async move {
                let data = match delivery.data {
                    Some(v) => v,
                    None if delivery.meta.raw.is_empty() => Value::Object(Map::new()),
                    None => match serde_json::from_slice::<Value>(&delivery.meta.raw) {
                        Ok(v) => v,
                        Err(_) => {
                            return Ok(DispatchResult::Reject(format!(
                                "the data of {} does not decode into its mail outcome",
                                delivery.meta.event_type
                            )));
                        }
                    },
                };
                match MailOutcome::parse(&delivery.meta.event_type, &data) {
                    Ok(Some(outcome)) => handler(ctx, delivery.meta, outcome).await,
                    Ok(None) => {
                        tracing::warn!(
                            event_type = %delivery.meta.event_type,
                            job_id = %delivery.meta.job_id,
                            "flowcatalyst: a mail outcome of a type this version does not know was acknowledged"
                        );
                        Ok(DispatchResult::Ack)
                    }
                    Err(_) => Ok(DispatchResult::Reject(format!(
                        "the data of {} does not decode into its mail outcome",
                        delivery.meta.event_type
                    ))),
                }
            })
        }),
    )
}

/// Builds a [`TestDelivery`] matching how the platform delivers a [`MailOutcome`] event to a
/// service's named dispatch endpoint (for use with [`crate::deliver_to`]).
///
/// # Errors
///
/// Returns an error when `job_id` is empty or the envelope cannot be serialized.
pub fn mail_outcome_delivery(
    job_id: &str,
    client_code: Option<&str>,
    outcome: &MailOutcome,
) -> Result<TestDelivery, String> {
    if job_id.is_empty() {
        return Err("mail_outcome_delivery requires a non-empty job_id".to_owned());
    }
    let event_type = outcome.event_type().to_owned();
    let effective_client =
        client_code.filter(|c| !c.is_empty() && *c != ClientId::platform().as_str());
    let client_id = effective_client.map(|c| format!("clt_{c}"));
    let client_header = match (&client_id, effective_client) {
        (Some(cid), Some(cc)) => Some(format!("{cid}:{cc}")),
        (Some(_) | None, None) | (None, Some(_)) => None,
    };

    let mut env: BTreeMap<&'static str, Value> = BTreeMap::new();
    env.insert("id", Value::String(job_id.to_owned()));
    env.insert("type", Value::String(event_type.clone()));
    env.insert("attemptNumber", Value::from(1_u32));
    env.insert(
        "dataContentType",
        Value::String("application/json".to_owned()),
    );
    if let Some(cid) = client_id {
        env.insert("clientId", Value::String(cid));
    }
    if let Some(cc) = effective_client {
        env.insert("clientCode", Value::String(cc.to_owned()));
    }
    env.insert("data", outcome.to_data_json());
    let body = serde_json::to_string(&env).map_err(|e| format!("marshal mail outcome: {e}"))?;

    Ok(TestDelivery {
        job_id: job_id.to_owned(),
        event_type,
        client_header,
        body,
    })
}
