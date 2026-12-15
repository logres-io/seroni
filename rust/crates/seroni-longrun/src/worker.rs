//! Step execution loop, locking, hand-over, retries, cancellation, and deadline enforcement
//! (`docs/contracts/long-running-operations.md` §§6, 7, 8, 9).

use std::any::Any;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt;
use jiff::{SignedDuration, Timestamp};
use seroni_core::Context;
use seroni_db::{PgTimestamptz, Tx};
use seroni_trace::{attr_i64, attr_str, current_span};
use seroni_usecase::Sink;

use crate::event::emit_ended;
use crate::kind::{
    CODE_STEP_FAILED, CODE_TIMED_OUT, DEFAULT_STEP_ATTEMPTS, EncodedOutcome, RegisteredKind,
    StepRunError,
};
use crate::module::{LongRunError, LongRuns, RunsInner};
use crate::push::{PendingPush, write_push};
use crate::record::{
    LOCK_RUN, MARK_RUNNING, Record, SAVE_CHECKPOINT, SAVE_END, SAVE_RETRY, SAVE_SUCCESS, State,
    read_record,
};
use crate::start::Delivery;

/// Deferral when another delivery currently holds the run's advisory lock.
pub(crate) const BUSY_DELAY: Duration = Duration::from_secs(2);
/// Deferral when this process has no handler for the run's kind (rolling deployment).
pub(crate) const UNKNOWN_KIND_DELAY: Duration = Duration::from_secs(30);
/// Minimum deferral duration returned to the platform.
pub(crate) const MIN_DELAY: Duration = Duration::from_secs(1);
/// Maximum deferral duration returned at once.
pub(crate) const MAX_DELAY: Duration = Duration::from_secs(300);
/// Maximum retry backoff between consecutive failures of a step.
pub(crate) const MAX_BACKOFF: Duration = Duration::from_secs(300);

const TIMED_OUT_MESSAGE: &str = "This took longer than it is allowed to and was stopped.";
const STEP_FAILED_MESSAGE: &str =
    "This could not be completed. Try again, and contact support if it keeps failing.";

/// Delivery disposition returned to the FlowCatalyst receiver (or local/test driver).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Disposition {
    /// Wait before the platform delivers the job again; `None` acknowledges the delivery.
    pub retry_in: Option<Duration>,
}

impl Disposition {
    /// Acknowledge the delivery.
    #[must_use]
    pub const fn ack() -> Self {
        Self { retry_in: None }
    }

    /// Defer the delivery, clamped to `[1s, 5m]`.
    #[must_use]
    pub fn retry_in(delay: Duration) -> Self {
        Self {
            retry_in: Some(delay.clamp(MIN_DELAY, MAX_DELAY)),
        }
    }

    /// Reports whether this disposition acknowledges the delivery.
    #[must_use]
    pub const fn is_ack(self) -> bool {
        self.retry_in.is_none()
    }
}

pub(crate) struct Turn {
    pub(crate) again: bool,
    pub(crate) answer: Disposition,
    pub(crate) kind: Option<String>,
    pub(crate) state: Option<State>,
    pub(crate) ended: bool,
}

impl LongRuns {
    /// Processes one dispatch job delivery (work job or deadline timer) for `cx`'s client
    /// (contract §6).
    ///
    /// Runs bounded steps one after another, each in its own PostgreSQL transaction, until the
    /// run ends or the delivery budget expires and hands over to a follow-up job.
    ///
    /// # Errors
    ///
    /// Returns [`LongRunError`] only when the database or outbox cannot record state (the
    /// receiver maps this to `503` so the platform retries). Step failures are recorded on the
    /// run and acknowledged.
    pub async fn deliver(
        &self,
        cx: &Context,
        delivery: Delivery,
    ) -> Result<Disposition, LongRunError> {
        let turn = self.deliver_turn(cx, delivery).await?;
        Ok(turn.answer)
    }

    pub(crate) async fn deliver_turn(
        &self,
        cx: &Context,
        delivery: Delivery,
    ) -> Result<Turn, LongRunError> {
        if delivery.run.is_empty() {
            tracing::warn!("long run: a delivery names no run; acknowledged");
            return Ok(Turn {
                again: false,
                answer: Disposition::ack(),
                kind: None,
                state: None,
                ended: false,
            });
        }

        if let Some(span) = current_span() {
            span.set_attr(attr_str("fw.longrun.id", delivery.run.clone()));
        }

        let began = self.inner.clock.now();
        loop {
            let turn = self.inner.run_turn(cx, &delivery, began).await?;
            if let (Some(span), Some(kind), Some(state)) =
                (current_span(), turn.kind.as_ref(), turn.state)
            {
                span.set_attr(attr_str("fw.longrun.kind", kind.clone()));
                span.set_attr(attr_str("fw.longrun.state", state.as_str()));
            }
            if !turn.again {
                return Ok(turn);
            }
        }
    }
}

impl RunsInner {
    async fn run_turn(
        &self,
        cx: &Context,
        delivery: &Delivery,
        began: Timestamp,
    ) -> Result<Turn, LongRunError> {
        let mut tx = self
            .db
            .begin_read_committed()
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;

        let locked: bool = sqlx::query_scalar(LOCK_RUN)
            .bind(&delivery.run)
            .fetch_one(tx.conn())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;

        if !locked {
            drop(tx.rollback().await);
            return Ok(Turn {
                again: false,
                answer: Disposition::retry_in(BUSY_DELAY),
                kind: None,
                state: None,
                ended: false,
            });
        }

        let rec = read_record(tx.conn(), &delivery.run, cx.client())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;
        let Some(mut rec) = rec else {
            drop(tx.rollback().await);
            tracing::warn!(
                run = %delivery.run,
                client = %cx.client(),
                "long run: a delivery names a run this client does not have; acknowledged"
            );
            return Ok(Turn {
                again: false,
                answer: Disposition::ack(),
                kind: None,
                state: None,
                ended: false,
            });
        };

        let mut here = Turn {
            again: false,
            answer: Disposition::ack(),
            kind: Some(rec.kind.clone()),
            state: Some(rec.state),
            ended: false,
        };

        if rec.state.is_terminal() {
            drop(tx.rollback().await);
            return Ok(here);
        }

        let now = self.clock.now();
        if delivery.deadline {
            if now < rec.deadline_at {
                drop(tx.rollback().await);
                here.answer = Disposition::retry_in(duration_between(now, rec.deadline_at));
                return Ok(here);
            }
            return self
                .end_run(
                    cx,
                    tx,
                    &mut rec,
                    State::Failed,
                    Some(CODE_TIMED_OUT),
                    Some(TIMED_OUT_MESSAGE),
                    0,
                    now,
                )
                .await;
        }

        if delivery.seq < rec.dispatch_seq {
            drop(tx.rollback().await);
            return Ok(here);
        }
        if delivery.seq > rec.dispatch_seq {
            drop(tx.rollback().await);
            tracing::error!(
                run = %rec.id,
                seq = delivery.seq,
                record_seq = rec.dispatch_seq,
                "long run: a job is numbered above its record; acknowledged"
            );
            return Ok(here);
        }
        if rec.cancel_at.is_some() {
            return self
                .end_run(cx, tx, &mut rec, State::Cancelled, None, None, 0, now)
                .await;
        }
        if now >= rec.deadline_at {
            return self
                .end_run(
                    cx,
                    tx,
                    &mut rec,
                    State::Failed,
                    Some(CODE_TIMED_OUT),
                    Some(TIMED_OUT_MESSAGE),
                    0,
                    now,
                )
                .await;
        }
        if let Some(next_at) = rec.next_attempt_at
            && now < next_at
        {
            drop(tx.rollback().await);
            here.answer = Disposition::retry_in(duration_between(now, next_at));
            return Ok(here);
        }

        let Some(registered) = self.get_kind(&rec.kind) else {
            drop(tx.rollback().await);
            tracing::warn!(
                run = %rec.id,
                kind = %rec.kind,
                "long run: this process has no step function for the run's kind; deferred"
            );
            here.answer = Disposition::retry_in(UNKNOWN_KIND_DELAY);
            return Ok(here);
        };

        if rec.state == State::Queued {
            let res = sqlx::query(MARK_RUNNING)
                .bind(&rec.id)
                .bind(&rec.client)
                .bind(PgTimestamptz(now))
                .execute(tx.conn())
                .await
                .map_err(|e| LongRunError::Database(e.to_string()))?;
            ensure_one_row(res.rows_affected())?;

            rec.state = State::Running;
            rec.started_at = Some(now);
            let pending_push = write_push(
                self.pushes.as_ref(),
                &self.outbox,
                self.push_interval,
                &mut tx,
                cx,
                &rec,
                now,
                true,
            )
            .await
            .map_err(LongRunError::Internal)?;

            tx.commit()
                .await
                .map_err(|e| LongRunError::Database(e.to_string()))?;
            if let Some(p) = pending_push {
                p.broadcast().await;
            }
            self.inc_started(&rec.kind);
            return Ok(Turn {
                again: true,
                answer: Disposition::ack(),
                kind: Some(rec.kind),
                state: Some(State::Running),
                ended: false,
            });
        }

        self.run_step(cx, tx, rec, registered, began).await
    }

    async fn run_step(
        &self,
        cx: &Context,
        mut tx: Tx,
        mut rec: Record,
        registered: Arc<RegisteredKind>,
        began: Timestamp,
    ) -> Result<Turn, LongRunError> {
        let step_began = self.clock.now();
        let step_num = rec.steps;

        let step_res = AssertUnwindSafe((registered.run)(cx.clone(), &rec, &mut tx))
            .catch_unwind()
            .await;

        let now = self.clock.now();
        self.record_step_duration(&rec.kind, duration_between(step_began, now));

        let outcome = match step_res {
            Ok(Ok(out)) => out,
            Ok(Err(err)) => {
                drop(tx.rollback().await);
                record_step_event(step_num, "error");
                self.inc_stepped(&rec.kind, "error");
                return self.record_failure(cx, &mut rec, err).await;
            }
            Err(panic_payload) => {
                drop(tx.rollback().await);
                let msg = panic_message(panic_payload);
                record_step_event(step_num, "error");
                self.inc_stepped(&rec.kind, "error");
                return self
                    .record_failure(
                        cx,
                        &mut rec,
                        StepRunError::Transient(format!("the step panicked: {msg}")),
                    )
                    .await;
            }
        };

        match outcome {
            EncodedOutcome::Done {
                result,
                result_object,
            } => {
                let (store, key, content_type, filename, bytes) = match result_object {
                    Some(obj) => (
                        Some(obj.store),
                        Some(obj.key),
                        obj.content_type.filter(|s| !s.is_empty()),
                        obj.filename.filter(|s| !s.is_empty()),
                        Some(obj.bytes),
                    ),
                    None => (None, None, None, None, None),
                };
                let res = sqlx::query(SAVE_SUCCESS)
                    .bind(&rec.id)
                    .bind(&rec.client)
                    .bind(rec.steps)
                    .bind(rec.dispatch_seq)
                    .bind(&result)
                    .bind(store.as_deref())
                    .bind(key.as_deref())
                    .bind(content_type.as_deref())
                    .bind(filename.as_deref())
                    .bind(bytes)
                    .bind(PgTimestamptz(now))
                    .execute(tx.conn())
                    .await
                    .map_err(|e| LongRunError::Database(e.to_string()))?;
                ensure_one_row(res.rows_affected())?;

                rec.state = State::Succeeded;
                rec.steps += 1;
                if rec.total > 0 {
                    rec.done = rec.total;
                }
                let pending_push = self.finish_in_tx(cx, &mut tx, &rec, None, now).await?;
                tx.commit()
                    .await
                    .map_err(|e| LongRunError::Database(e.to_string()))?;
                if let Some(p) = pending_push {
                    p.broadcast().await;
                }

                record_step_event(step_num, "succeeded");
                self.inc_stepped(&rec.kind, "succeeded");
                self.log_and_count_ended(&rec, None, now);

                Ok(Turn {
                    again: false,
                    answer: Disposition::ack(),
                    kind: Some(rec.kind),
                    state: Some(State::Succeeded),
                    ended: true,
                })
            }
            EncodedOutcome::Fail { code, message } => {
                let turn = self
                    .end_run(
                        cx,
                        tx,
                        &mut rec,
                        State::Failed,
                        Some(&code),
                        Some(&message),
                        1,
                        now,
                    )
                    .await?;
                record_step_event(step_num, "failed");
                self.inc_stepped(&rec.kind, "failed");
                Ok(turn)
            }
            EncodedOutcome::Continue {
                checkpoint,
                done,
                total,
                detail,
                delay,
            } => {
                let elapsed = duration_between(began, now);
                let hand_over = delay.is_some() || elapsed >= self.budget;
                let mut seq = rec.dispatch_seq;
                if hand_over {
                    seq += 1;
                    let scheduled_for = delay.filter(|d| !d.is_zero()).map(|d| {
                        let sd = SignedDuration::try_from(d).unwrap_or_default();
                        now.checked_add(sd).unwrap_or(now)
                    });
                    let job = self
                        .work_job(&rec.kind, &rec.id, seq, scheduled_for)
                        .map_err(LongRunError::Internal)?;
                    self.outbox
                        .write_dispatch_jobs(&mut tx, cx, &[job])
                        .await
                        .map_err(|e| LongRunError::Database(e.to_string()))?;
                }

                let res = sqlx::query(SAVE_CHECKPOINT)
                    .bind(&rec.id)
                    .bind(&rec.client)
                    .bind(rec.steps)
                    .bind(rec.dispatch_seq)
                    .bind(&checkpoint)
                    .bind(done)
                    .bind(total)
                    .bind(detail.as_deref())
                    .bind(seq)
                    .bind(PgTimestamptz(now))
                    .execute(tx.conn())
                    .await
                    .map_err(|e| LongRunError::Database(e.to_string()))?;
                ensure_one_row(res.rows_affected())?;

                rec.steps += 1;
                rec.done = done;
                rec.total = total;
                let pending_push = write_push(
                    self.pushes.as_ref(),
                    &self.outbox,
                    self.push_interval,
                    &mut tx,
                    cx,
                    &rec,
                    now,
                    false,
                )
                .await
                .map_err(LongRunError::Internal)?;

                tx.commit()
                    .await
                    .map_err(|e| LongRunError::Database(e.to_string()))?;
                if let Some(p) = pending_push {
                    p.broadcast().await;
                }

                record_step_event(step_num, "continued");
                self.inc_stepped(&rec.kind, "continued");

                if hand_over {
                    tracing::debug!(
                        run = %rec.id,
                        kind = %rec.kind,
                        steps = rec.steps,
                        seq,
                        "long run handed over to a follow-up job"
                    );
                    Ok(Turn {
                        again: false,
                        answer: Disposition::ack(),
                        kind: Some(rec.kind),
                        state: Some(State::Running),
                        ended: false,
                    })
                } else {
                    Ok(Turn {
                        again: true,
                        answer: Disposition::ack(),
                        kind: Some(rec.kind),
                        state: Some(State::Running),
                        ended: false,
                    })
                }
            }
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal terminal transition helper"
    )]
    async fn end_run(
        &self,
        cx: &Context,
        mut tx: Tx,
        rec: &mut Record,
        state: State,
        code: Option<&str>,
        message: Option<&str>,
        steps_taken: i32,
        now: Timestamp,
    ) -> Result<Turn, LongRunError> {
        let code_opt = code.filter(|s| !s.is_empty());
        let msg_opt = message.filter(|s| !s.is_empty());
        let res = sqlx::query(SAVE_END)
            .bind(&rec.id)
            .bind(&rec.client)
            .bind(rec.steps)
            .bind(rec.dispatch_seq)
            .bind(state.as_str())
            .bind(code_opt)
            .bind(msg_opt)
            .bind(steps_taken)
            .bind(PgTimestamptz(now))
            .execute(tx.conn())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;
        ensure_one_row(res.rows_affected())?;

        rec.state = state;
        rec.steps += steps_taken;
        let pending_push = self.finish_in_tx(cx, &mut tx, rec, code_opt, now).await?;
        tx.commit()
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;
        if let Some(p) = pending_push {
            p.broadcast().await;
        }

        self.log_and_count_ended(rec, code_opt, now);
        Ok(Turn {
            again: false,
            answer: Disposition::ack(),
            kind: Some(rec.kind.clone()),
            state: Some(state),
            ended: true,
        })
    }

    async fn finish_in_tx(
        &self,
        cx: &Context,
        tx: &mut Tx,
        rec: &Record,
        error_code: Option<&str>,
        now: Timestamp,
    ) -> Result<Option<PendingPush>, LongRunError> {
        let pending_push = write_push(
            self.pushes.as_ref(),
            &self.outbox,
            self.push_interval,
            tx,
            cx,
            rec,
            now,
            true,
        )
        .await
        .map_err(LongRunError::Internal)?;

        let app = self.application_code();
        emit_ended(tx, &self.ids, &app, cx, rec, error_code, now)
            .await
            .map_err(LongRunError::Database)?;

        Ok(pending_push)
    }

    async fn record_failure(
        &self,
        cx: &Context,
        rec: &mut Record,
        err: StepRunError,
    ) -> Result<Turn, LongRunError> {
        let attempts = self
            .get_kind(&rec.kind)
            .map_or(DEFAULT_STEP_ATTEMPTS, |w| w.spec.attempts);

        let (fatal_code, cause_text) = match err {
            StepRunError::Fatal(fe) => (Some(fe.code), fe.message),
            StepRunError::Transient(msg) => {
                if rec.step_failures + 1 >= attempts {
                    (Some(CODE_STEP_FAILED), msg)
                } else {
                    (None, msg)
                }
            }
        };

        let mut tx = self
            .db
            .begin_read_committed()
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;

        let locked: bool = sqlx::query_scalar(LOCK_RUN)
            .bind(&rec.id)
            .fetch_one(tx.conn())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;
        if !locked {
            drop(tx.rollback().await);
            return Ok(Turn {
                again: false,
                answer: Disposition::ack(),
                kind: Some(rec.kind.clone()),
                state: Some(rec.state),
                ended: false,
            });
        }

        let now = self.clock.now();
        if let Some(code) = fatal_code {
            let res = sqlx::query(SAVE_END)
                .bind(&rec.id)
                .bind(&rec.client)
                .bind(rec.steps)
                .bind(rec.dispatch_seq)
                .bind(State::Failed.as_str())
                .bind(code)
                .bind(STEP_FAILED_MESSAGE)
                .bind(0_i32)
                .bind(PgTimestamptz(now))
                .execute(tx.conn())
                .await
                .map_err(|e| LongRunError::Database(e.to_string()))?;
            if res.rows_affected() == 0 {
                drop(tx.rollback().await);
                return Ok(Turn {
                    again: false,
                    answer: Disposition::ack(),
                    kind: Some(rec.kind.clone()),
                    state: Some(rec.state),
                    ended: false,
                });
            }
            rec.state = State::Failed;
            let pending_push = self.finish_in_tx(cx, &mut tx, rec, Some(code), now).await?;
            tx.commit()
                .await
                .map_err(|e| LongRunError::Database(e.to_string()))?;
            if let Some(p) = pending_push {
                p.broadcast().await;
            }
            tracing::error!(
                run = %rec.id,
                kind = %rec.kind,
                step = rec.steps,
                attempt = rec.step_failures + 1,
                error_code = code,
                cause = %cause_text,
                "long run: a step failed and the run is failed"
            );
            self.log_and_count_ended(rec, Some(code), now);
            return Ok(Turn {
                again: false,
                answer: Disposition::ack(),
                kind: Some(rec.kind.clone()),
                state: Some(State::Failed),
                ended: true,
            });
        }

        let wait = backoff_for(self.backoff, rec.step_failures);
        let wait_sd = SignedDuration::try_from(wait).unwrap_or_default();
        let next_at = now.checked_add(wait_sd).unwrap_or(now);

        let res = sqlx::query(SAVE_RETRY)
            .bind(&rec.id)
            .bind(&rec.client)
            .bind(rec.steps)
            .bind(rec.dispatch_seq)
            .bind(PgTimestamptz(next_at))
            .bind(PgTimestamptz(now))
            .execute(tx.conn())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;
        if res.rows_affected() == 0 {
            drop(tx.rollback().await);
            return Ok(Turn {
                again: false,
                answer: Disposition::ack(),
                kind: Some(rec.kind.clone()),
                state: Some(rec.state),
                ended: false,
            });
        }

        let job = self
            .work_job(&rec.kind, &rec.id, rec.dispatch_seq + 1, Some(next_at))
            .map_err(LongRunError::Internal)?;
        self.outbox
            .write_dispatch_jobs(&mut tx, cx, &[job])
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;

        tracing::warn!(
            run = %rec.id,
            kind = %rec.kind,
            step = rec.steps,
            attempt = rec.step_failures + 1,
            retry_in_ms = wait.as_millis(),
            cause = %cause_text,
            "long run: a step failed and is tried again"
        );

        Ok(Turn {
            again: false,
            answer: Disposition::ack(),
            kind: Some(rec.kind.clone()),
            state: Some(State::Running),
            ended: false,
        })
    }

    fn log_and_count_ended(&self, rec: &Record, error_code: Option<&str>, now: Timestamp) {
        let took_ms = now.duration_since(rec.created_at).as_millis();
        if let Some(code) = error_code {
            tracing::info!(
                run = %rec.id,
                kind = %rec.kind,
                state = rec.state.as_str(),
                steps = rec.steps,
                error_code = code,
                took_ms,
                "long run finished"
            );
        } else {
            tracing::info!(
                run = %rec.id,
                kind = %rec.kind,
                state = rec.state.as_str(),
                steps = rec.steps,
                took_ms,
                "long run finished"
            );
        }
        self.inc_finished(&rec.kind, rec.state.as_str());
    }
}

/// Computes the retry backoff before attempt `failures + 2`: `base * 2^failures`, capped at 5m.
pub(crate) fn backoff_for(base: Duration, failures: i32) -> Duration {
    let mut wait = base;
    for _ in 0..failures.max(0) {
        wait = wait.saturating_mul(2);
        if wait >= MAX_BACKOFF {
            return MAX_BACKOFF;
        }
    }
    wait.min(MAX_BACKOFF)
}

fn duration_between(start: Timestamp, end: Timestamp) -> Duration {
    let sd = end.duration_since(start);
    Duration::try_from(sd).unwrap_or(Duration::ZERO)
}

fn ensure_one_row(rows: u64) -> Result<(), LongRunError> {
    if rows == 1 {
        Ok(())
    } else {
        Err(LongRunError::Internal(format!(
            "longrun: a guarded update of a run changed {rows} rows, expected 1"
        )))
    }
}

fn record_step_event(number: i32, outcome: &'static str) {
    if let Some(span) = current_span() {
        span.add_event(
            "step",
            [
                attr_i64("number", i64::from(number)),
                attr_str("outcome", outcome),
            ],
        );
    }
}

fn panic_message(payload: Box<dyn Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic payload".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_and_caps_at_five_minutes() {
        let base = Duration::from_secs(5);
        assert_eq!(backoff_for(base, 0), Duration::from_secs(5));
        assert_eq!(backoff_for(base, 1), Duration::from_secs(10));
        assert_eq!(backoff_for(base, 2), Duration::from_secs(20));
        assert_eq!(backoff_for(base, 3), Duration::from_secs(40));
        assert_eq!(backoff_for(base, 4), Duration::from_secs(80));
        assert_eq!(backoff_for(base, 5), Duration::from_secs(160));
        assert_eq!(backoff_for(base, 6), Duration::from_secs(300));
        assert_eq!(backoff_for(base, 20), Duration::from_secs(300));
    }

    #[test]
    fn disposition_clamps_delay_between_one_second_and_five_minutes() {
        assert!(Disposition::ack().is_ack());
        assert_eq!(
            Disposition::retry_in(Duration::from_millis(50)).retry_in,
            Some(Duration::from_secs(1))
        );
        assert_eq!(
            Disposition::retry_in(Duration::from_secs(30)).retry_in,
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            Disposition::retry_in(Duration::from_secs(900)).retry_in,
            Some(Duration::from_secs(300))
        );
    }
}
