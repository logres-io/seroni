//! PostgreSQL `fw_dispatch_once` idempotency store for dispatch handlers.

#[cfg(feature = "postgres")]
mod pg {
    use jiff::Timestamp;
    use seroni_core::{MigrationFile, MigrationSet, ModuleId};
    use seroni_db::{Db, DbError, PgTimestamptz, Tx};

    use crate::receivers::Delivery;

    const PURGE_BATCH: u16 = 5_000;
    const PURGE_MAX_BATCHES: u32 = 200;
    const MAX_HANDLER_NAME: usize = 200;

    /// What [`Delivery::once`] did.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Once<T> {
        /// The work ran now and is committed; its value.
        Ran(T),
        /// An earlier delivery of the job has done it; the work did not run.
        AlreadyDone,
    }

    /// Why [`Delivery::once`] kept nothing: a redelivery runs the work again.
    #[derive(Debug, thiserror::Error)]
    #[non_exhaustive]
    pub enum OnceError<E> {
        /// The work failed; its error.
        #[error("{0}")]
        Work(E),
        /// The database failed.
        #[error(transparent)]
        Database(#[from] DbError),
        /// The handler name is not `[A-Za-z0-9._:-]{1,200}`.
        #[error("a handler name must match [A-Za-z0-9._:-]{{1,200}}, was '{0}'")]
        HandlerName(String),
    }

    impl Delivery {
        /// Does `work` once for this dispatch job, however often it is delivered: in one
        /// transaction (READ COMMITTED) that records the job under `handler` and runs `work`, which
        /// commits only when `work` returns `Ok`. When it fails, nothing is kept, the record
        /// included, so a redelivery runs it again. A repeat that arrives meanwhile waits for the
        /// first.
        ///
        /// Run a use case in the transaction with `UseCases::run_joined(.., tx)`.
        ///
        /// ```ignore
        /// let done = delivery
        ///     .once(&db, "flag-order", async |tx| use_cases.run_joined(&flag, &ctx, cmd, tx).await)
        ///     .await;
        /// ```
        ///
        /// # Errors
        ///
        /// [`OnceError::Work`] with the error of `work`; the others when it did not run or could
        /// not be committed.
        pub async fn once<T, E>(
            &self,
            db: &Db,
            handler: &str,
            work: impl AsyncFnOnce(&mut Tx) -> Result<T, E>,
        ) -> Result<Once<T>, OnceError<E>> {
            let well_formed = (1..=MAX_HANDLER_NAME).contains(&handler.len())
                && handler
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b));
            if !well_formed {
                return Err(OnceError::HandlerName(handler.to_owned()));
            }
            let mut tx = db.begin_read_committed().await?;
            let first = claim_once(&mut tx, handler, &self.meta.job_id).await?;
            // a transaction that is dropped is rolled back
            if !first {
                return Ok(Once::AlreadyDone);
            }
            let value = work(&mut tx).await.map_err(OnceError::Work)?;
            tx.commit().await?;
            Ok(Once::Ran(value))
        }
    }

    /// Module id of the FlowCatalyst dispatch-once migration set.
    pub const FLOWCATALYST_MODULE_ID: ModuleId = ModuleId::of("flowcatalyst");

    /// Returns the migration set creating `fw_dispatch_once`.
    #[must_use]
    pub fn migration_set() -> MigrationSet {
        MigrationSet::new(
            FLOWCATALYST_MODULE_ID,
            [MigrationFile::embedded(
                "V0001__create_dispatch_once.sql",
                include_bytes!("../migrations/V0001__create_dispatch_once.sql"),
            )],
        )
    }

    /// Marks `(handler, job_id)` inside an existing database transaction. A dispatch handler uses
    /// [`Delivery::once`], which owns the transaction too.
    ///
    /// Returns `Ok(true)` if this is the first time the pair was recorded, `Ok(false)` if already
    /// processed (idempotent duplicate).
    ///
    /// # Errors
    ///
    /// Returns `sqlx::Error` on database failure.
    pub async fn claim_once(tx: &mut Tx, handler: &str, job_id: &str) -> Result<bool, sqlx::Error> {
        let res = sqlx::query(
            "INSERT INTO fw_dispatch_once (handler, job_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        )
        .bind(handler)
        .bind(job_id)
        .execute(tx.conn())
        .await?;
        Ok(res.rows_affected() == 1)
    }

    /// Deletes the rows older than `before` from `fw_dispatch_once`, 5 000 at a time so that no
    /// statement holds many locks or runs long, and at most 1 000 000 in one call: the next call
    /// goes on. Returns how many it deleted.
    ///
    /// # Errors
    ///
    /// Returns `sqlx::Error` on database failure.
    pub async fn purge_once_before(db: &Db, before: Timestamp) -> Result<u64, sqlx::Error> {
        let mut deleted = 0;
        for _ in 0..PURGE_MAX_BATCHES {
            let batch = sqlx::query(
                "DELETE FROM fw_dispatch_once WHERE ctid IN (SELECT ctid FROM fw_dispatch_once WHERE processed_at < $1 LIMIT $2)",
            )
            .bind(PgTimestamptz(before))
            .bind(i64::from(PURGE_BATCH))
            .execute(db.pool())
            .await?
            .rows_affected();
            deleted += batch;
            if batch < u64::from(PURGE_BATCH) {
                break;
            }
        }
        Ok(deleted)
    }
}

#[cfg(feature = "postgres")]
pub use pg::{
    FLOWCATALYST_MODULE_ID, Once, OnceError, claim_once, migration_set, purge_once_before,
};
