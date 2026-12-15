//! FlowCatalyst named dispatch receiver integration for [`seroni_workflow::Workflows`]
//! (`docs/contracts/workflows.md` §§1, 5, 7).

use std::sync::Arc;

use seroni_core::{Problem, StartupError};
use seroni_workflow::{
    ENDPOINT_NAME, MODULE_ID, WorkflowDefinitions, WorkflowDelivery, WorkflowDisposition,
    Workflows, job_code_pattern, workflow_definitions,
};

use crate::receivers::{DispatchResult, Receivers};

/// Wires durable workflow dispatch delivery onto `receivers` and returns [`WorkflowDefinitions`]
/// for platform definition sync (including Mermaid `stateDiagram-v2` process definitions).
///
/// # Errors
///
/// Returns [`StartupError`] if `receivers` has no `subscription_target_base_url` or handler
/// registration fails.
pub fn serve_workflows(
    receivers: &Receivers,
    application: &str,
    workflows: &Workflows,
) -> Result<WorkflowDefinitions, StartupError> {
    let target = receivers.dispatch_target(ENDPOINT_NAME).map_err(|e| {
        StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("flowcatalyst.subscription-target-base-url"),
            e,
        )])
    })?;
    workflows.deliver_to(application, &target).map_err(|e| {
        StartupError::new(vec![Problem::new(
            Some(MODULE_ID.as_str()),
            Some("deliver_to"),
            e.to_string(),
        )])
    })?;

    let pattern = job_code_pattern(application);
    let wf = workflows.clone();
    receivers
        .on_dispatch_named(
            ENDPOINT_NAME,
            &pattern,
            Arc::new(move |cx, delivery| {
                let wf = wf.clone();
                Box::pin(async move {
                    let parsed: WorkflowDelivery = match delivery.data {
                        Some(val) => serde_json::from_value(val)
                            .map_err(|e| format!("malformed workflow delivery: {e}"))?,
                        None => serde_json::from_slice(&delivery.meta.raw)
                            .map_err(|e| format!("malformed workflow delivery: {e}"))?,
                    };
                    match wf.deliver(&cx, &parsed).await {
                        Ok(WorkflowDisposition::Ack) => Ok(DispatchResult::Ack),
                        Ok(WorkflowDisposition::Retry(d)) => Ok(DispatchResult::Defer(d)),
                        Err(e) => Err(e.to_string()),
                    }
                })
            }),
        )
        .map_err(|msg| {
            StartupError::new(vec![Problem::new(
                Some(MODULE_ID.as_str()),
                Some("serve_workflows"),
                msg,
            )])
        })?;

    Ok(workflow_definitions(application, workflows))
}
