//! Static client onboarding for services running without FlowCatalyst (`flowcatalyst.enabled=false`,
//! `docs/contracts/tenant-lifecycle.md` §4.5).

use std::sync::atomic::Ordering;

use seroni_core::{ClientId, Context, StartupError};

use crate::hooks::{ErasedHookOutcome, HookCallError, HookInput, HookPoint, RegisteredHook};
use crate::module::{ClientRegistry, MODULE_ID};
use crate::reconcile::platform_context;
use crate::source::{PLATFORM_ACTIVE, PlatformState};
use crate::state::{ClientState, TRANSITION_ONBOARD};
use crate::store::read_row;
use crate::usecases::{ApplyCommand, FinishCommand};

const MAX_STATIC_STEPS: i32 = 100_000;

impl ClientRegistry {
    /// Writes and onboards every client named in `static_clients` in process at start-up
    /// (contract §4.5).
    ///
    /// Already-onboarded static clients are left untouched.
    ///
    /// # Errors
    ///
    /// Returns [`StartupError`] if any onboarding hook fails or database persistence fails.
    pub async fn start_static(&self) -> Result<(), StartupError> {
        self.seal();
        for client in &self.inner.static_clients {
            self.onboard_static(client).await.map_err(|msg| {
                StartupError::of(
                    Some(MODULE_ID.as_str()),
                    Some("static_clients"),
                    format!("onboard static client '{client}': {msg}"),
                )
            })?;
        }
        self.inner.filled.store(true, Ordering::Release);
        self.measure().await.map_err(|e| {
            StartupError::of(
                Some(MODULE_ID.as_str()),
                Some("static_clients"),
                e.to_string(),
            )
        })?;
        Ok(())
    }

    async fn onboard_static(&self, client: &ClientId) -> Result<(), String> {
        let cx = platform_context().for_client(client.clone());
        let now = self.inner.clock.now();
        let answer = PlatformState {
            platform_id: String::new(),
            client: Some(client.clone()),
            status: PLATFORM_ACTIVE.to_owned(),
            enabled: true,
            entitled_at: Some(now),
            offboarding: None,
            revision: 1,
        };
        let _ = self
            .uc_apply(
                &cx,
                ApplyCommand {
                    client,
                    answer: &answer,
                    found: true,
                    adopt: false,
                    is_static: true,
                },
            )
            .await
            .map_err(|e| e.to_string())?;

        let Some((row, _)) = read_row(self.inner.db.pool(), client).await? else {
            return Ok(());
        };
        if row.onboarded_at.is_some() {
            return Ok(());
        }

        for hook in self.inner.hooks_at(HookPoint::OnOnboard) {
            self.run_hook_in_process(&cx, &hook).await?;
        }

        let committed = self
            .uc_finish(
                &cx,
                FinishCommand {
                    client: client.clone(),
                    run_id: None,
                    transition: TRANSITION_ONBOARD.to_owned(),
                    is_static: true,
                    key_destroyed_at: None,
                    hooks: Vec::new(),
                },
                None,
            )
            .await
            .map_err(|e| e.to_string())?;

        self.forget(client);
        if let Some(ev) = committed.event() {
            self.changed(client, Some(ClientState::Onboarding), ev.state, "static");
        }
        Ok(())
    }

    async fn run_hook_in_process(&self, cx: &Context, hook: &RegisteredHook) -> Result<(), String> {
        let mut checkpoint: Option<String> = None;
        for number in 1..=MAX_STATIC_STEPS {
            let Some((row, _)) = read_row(self.inner.db.pool(), cx.client()).await? else {
                return Err(format!(
                    "client '{}' vanished during onboarding",
                    cx.client()
                ));
            };
            let mut tx = self
                .inner
                .db
                .begin_read_committed()
                .await
                .map_err(|e| format!("begin tx: {e}"))?;
            let res = hook
                .call(HookInput {
                    client: row,
                    cx: cx.clone(),
                    tx: &mut tx,
                    checkpoint: checkpoint.clone(),
                    run_id: "static".to_owned(),
                    number,
                    files: None,
                })
                .await;
            match res {
                Err(HookCallError::Fatal { code, message }) => {
                    drop(tx.rollback().await);
                    return Err(format!("hook '{}' failed ({code}): {message}", hook.name));
                }
                Err(HookCallError::Transient(msg)) => {
                    drop(tx.rollback().await);
                    return Err(format!("hook '{}' errored: {msg}", hook.name));
                }
                Ok(ErasedHookOutcome::Fail { code, message }) => {
                    drop(tx.rollback().await);
                    return Err(format!("hook '{}' failed ({code}): {message}", hook.name));
                }
                Ok(ErasedHookOutcome::Continue(next)) => {
                    tx.commit().await.map_err(|e| format!("commit tx: {e}"))?;
                    checkpoint = Some(next);
                }
                Ok(ErasedHookOutcome::Done(_)) => {
                    tx.commit().await.map_err(|e| format!("commit tx: {e}"))?;
                    return Ok(());
                }
            }
        }
        Err(format!(
            "hook '{}' did not finish within {MAX_STATIC_STEPS} steps",
            hook.name
        ))
    }
}
