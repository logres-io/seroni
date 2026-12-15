//! PostgreSQL `fw_dispatch_once` idempotency store for dispatch handlers.

#[cfg(feature = "postgres")]
mod pg {
    use jiff::Timestamp;
    use seroni_core::{MigrationFile, MigrationSet, ModuleId};
    use seroni_db::{Db, Tx};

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

    /// Marks `(handler, job_id)` inside an existing database transaction.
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

    /// Deletes rows older than `before` from `fw_dispatch_once`.
    ///
    /// # Errors
    ///
    /// Returns `sqlx::Error` on database failure.
    pub async fn purge_once_before(db: &Db, before: Timestamp) -> Result<u64, sqlx::Error> {
        let res = sqlx::query("DELETE FROM fw_dispatch_once WHERE processed_at < $1")
            .bind(seroni_db::PgTimestamptz(before))
            .execute(db.pool())
            .await?;
        Ok(res.rows_affected())
    }
}

#[cfg(feature = "postgres")]
pub use pg::{FLOWCATALYST_MODULE_ID, claim_once, migration_set, purge_once_before};
