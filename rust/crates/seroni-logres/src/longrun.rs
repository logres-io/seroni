//! FlowCatalyst named dispatch receiver integration for [`seroni_longrun::LongRuns`]
//! (`docs/contracts/long-running-operations.md` §6.1).

use std::sync::Arc;

use seroni_core::{Problem, StartupError};
use seroni_longrun::{
    Delivery, ENDPOINT_NAME, LongRunDefinitions, LongRuns, MODULE_ID, job_code_pattern,
    long_runs_definitions,
};

use crate::receivers::{DispatchResult, Receivers};

/// Wires the receiving half of long-running operations onto `receivers`:
///
/// 1. Refuses if `runs` was built with local delivery (`with_local_delivery`).
/// 2. Resolves `receivers.dispatch_target("long-runs")`.
/// 3. Calls `runs.deliver_to(application, &target)` so new runs emit jobs targeting this endpoint.
/// 4. Registers the handler on named dispatch endpoint `long-runs` for `{application}:long-run:*`.
/// 5. Returns [`LongRunDefinitions`] carrying `{application}:long-run:run:ended` for sync.
///
/// # Errors
///
/// Returns [`StartupError`] when local delivery is enabled, `subscription_target_base_url` is
/// missing, the application code or target URL is invalid, or handler registration fails.
pub fn serve_long_runs(
    receivers: &Receivers,
    application: &str,
    runs: &LongRuns,
) -> Result<LongRunDefinitions, StartupError> {
    if runs.delivers_locally() {
        return Err(StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("serve_long_runs"),
            "the long-run module was built with with_local_delivery, which delivers the runs' \
             dispatch jobs in this process; it cannot be used together with the platform's \
             receiver",
        )]));
    }

    let target = receivers.dispatch_target(ENDPOINT_NAME).map_err(|msg| {
        StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("flowcatalyst.subscription-target-base-url"),
            msg,
        )])
    })?;

    runs.deliver_to(application, &target)?;

    let pattern = job_code_pattern(application);
    let runs_cloned = runs.clone();
    receivers
        .on_dispatch_named(
            ENDPOINT_NAME,
            &pattern,
            Arc::new(move |cx, delivery| {
                let runs = runs_cloned.clone();
                Box::pin(async move {
                    let payload: Delivery = match delivery.data {
                        Some(val) => serde_json::from_value(val)
                            .map_err(|e| format!("invalid long-run delivery payload: {e}"))?,
                        None => serde_json::from_slice(&delivery.meta.raw)
                            .map_err(|e| format!("invalid long-run raw delivery payload: {e}"))?,
                    };
                    let disposition = runs
                        .deliver(&cx, payload)
                        .await
                        .map_err(|e| e.to_string())?;
                    Ok(match disposition.retry_in {
                        Some(delay) => DispatchResult::Defer(delay),
                        None => DispatchResult::Ack,
                    })
                })
            }),
        )
        .map_err(|msg| {
            StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some("serve_long_runs"),
                msg,
            )])
        })?;

    Ok(long_runs_definitions(application))
}
