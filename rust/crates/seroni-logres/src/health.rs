//! The health checks of the platform connection (flowcatalyst contract sections 1 and 3). Both are
//! informational: the platform is not on the request path, so its outage must not take every
//! replica out of rotation. `app.health.critical` makes either decide readiness.

use std::sync::Arc;

use seroni_core::health::{CheckResult, Criticality};
use seroni_core::{Boot, StartupError};

use crate::client::PlatformClient;
use crate::module::Logres;
use crate::receivers::Receivers;

/// The health check of the platform connection.
pub const PLATFORM_CHECK_NAME: &str = "flowcatalyst";
/// The health check of the outbox's backlog.
pub const OUTBOX_CHECK_NAME: &str = "outbox";

pub(crate) fn add_platform_check(boot: &Boot, logres: &Logres) -> Result<(), StartupError> {
    let (client, receivers) = (Arc::clone(logres.client()), Arc::clone(logres.receivers()));
    boot.health()
        .add(PLATFORM_CHECK_NAME, Criticality::Informational, move || {
            platform(Arc::clone(&client), Arc::clone(&receivers))
        })
}

async fn platform(client: Arc<PlatformClient>, receivers: Arc<Receivers>) -> CheckResult {
    let registered = receivers.registered();
    // a token that does not name the service principal runs no handler
    let answered = if registered.has_dispatch || registered.has_jobs {
        client.service_principal().await.map(drop)
    } else {
        client.verify_credentials().await
    };
    match answered {
        Ok(()) => CheckResult::Up,
        Err(e) => CheckResult::Down(e.to_string()),
    }
}

#[cfg(feature = "postgres")]
pub(crate) use outbox::add_outbox_check;

#[cfg(feature = "postgres")]
mod outbox {
    use std::sync::Arc;
    use std::time::Duration;

    use jiff::{SignedDuration, Timestamp};
    use seroni_core::health::{CheckResult, Criticality};
    use seroni_core::{Boot, StartupError};
    use seroni_db::{Db, PgTimestamptz};

    use super::OUTBOX_CHECK_NAME;

    /// Two sub-queries, so that each uses its partial index (0 pending, 9 in progress). A row that
    /// failed for good is not a backlog: the processor does not try it again.
    const OLDEST_UNDELIVERED: &str = "SELECT LEAST(\
         (SELECT min(created_at) FROM outbox_messages WHERE status = 0), \
         (SELECT min(created_at) FROM outbox_messages WHERE status = 9))";

    pub(crate) fn add_outbox_check(
        boot: &Boot,
        db: Db,
        stale_after: Duration,
    ) -> Result<(), StartupError> {
        let stale_after = SignedDuration::try_from(stale_after).unwrap_or(SignedDuration::MAX);
        let clock = boot.clock();
        boot.health()
            .add(OUTBOX_CHECK_NAME, Criticality::Informational, move || {
                let (db, clock) = (db.clone(), Arc::clone(&clock));
                // the clock that the outbox writer stamps created_at with
                async move { backlog(&db, clock.now(), stale_after).await }
            })
    }

    async fn backlog(db: &Db, now: Timestamp, stale_after: SignedDuration) -> CheckResult {
        let oldest: Option<PgTimestamptz> = match sqlx::query_scalar(OLDEST_UNDELIVERED)
            .fetch_one(db.pool())
            .await
        {
            Ok(oldest) => oldest,
            Err(e) => return CheckResult::Down(format!("the outbox could not be read: {e}")),
        };
        match oldest.map(|at| now.duration_since(at.0)) {
            Some(age) if age > stale_after => CheckResult::Down(format!(
                "the oldest undelivered outbox row has waited {}s (stale after {}s); is the \
                 platform's outbox processor running against this database?",
                age.as_secs(),
                stale_after.as_secs()
            )),
            _ => CheckResult::Up,
        }
    }
}
