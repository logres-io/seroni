//! The `database` driver: the flag tables every language shares (`docs/contracts/flags.md` section 6).

use std::collections::BTreeMap;

use serde_json::Value;
use seroni_core::{BoxFuture, MigrationFile, MigrationSet};
use sqlx::PgConnection;

use crate::eval::{ClientOverride, FlagState, Rule, Snapshot};
use crate::flag::{FlagDefinition, MODULE_ID, ValueType};
use crate::store::FlagStore;

/// The migration set creating `fw_feature_flags`, `fw_feature_flag_overrides` and
/// `fw_feature_flag_revisions`, with the bytes of the Java and Go file.
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        MODULE_ID,
        [MigrationFile::embedded(
            "V0001__create_feature_flags.sql",
            include_bytes!("../migrations/V0001__create_feature_flags.sql"),
        )],
    )
}

/// PostgreSQL [`FlagStore`] on the tables of [`migration_set`], which Go, Java and TypeScript
/// services read and write too.
///
/// Run [`Self::sync_definitions`] at every start: [`FlagStore::save`] changes only flags that are
/// in the table.
#[derive(Clone)]
pub struct PostgresFlagStore {
    db: seroni_db::Db,
    application: String,
}

impl PostgresFlagStore {
    /// Creates a PostgreSQL flag store for `application` (the name its snapshots carry; the tables
    /// belong to one application's database).
    pub fn new(db: seroni_db::Db, application: impl Into<String>) -> Self {
        Self {
            db,
            application: application.into(),
        }
    }

    /// Writes what the code declares and leaves alone what operators changed. A flag the code no
    /// longer has stays, marked `in_code = FALSE`.
    ///
    /// # Errors
    ///
    /// When the database refuses or cannot be reached.
    pub async fn sync_definitions(&self, defs: &[FlagDefinition]) -> Result<(), String> {
        self.sync(defs)
            .await
            .map_err(|e| format!("flags postgres sync: {e}"))
    }

    async fn sync(&self, defs: &[FlagDefinition]) -> Result<(), sqlx::Error> {
        let mut tx = self.db.pool().begin().await?;
        let mut keys = Vec::with_capacity(defs.len());
        for d in defs {
            keys.push(d.key.clone());
            sqlx::query(
                "INSERT INTO fw_feature_flags (
                     flag_key, value_type, allowed_values, code_default, description,
                     lifecycle, governance, expose_to_client, review_after, in_code, salt, updated_at
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::date, TRUE, $1, now())
                 ON CONFLICT (flag_key) DO UPDATE SET
                     value_type       = EXCLUDED.value_type,
                     allowed_values   = EXCLUDED.allowed_values,
                     code_default     = EXCLUDED.code_default,
                     description      = EXCLUDED.description,
                     lifecycle        = EXCLUDED.lifecycle,
                     governance       = EXCLUDED.governance,
                     expose_to_client = EXCLUDED.expose_to_client,
                     review_after     = EXCLUDED.review_after,
                     in_code          = TRUE,
                     updated_at       = EXCLUDED.updated_at",
            )
            .bind(&d.key)
            .bind(wire(&d.value_type)?)
            .bind(json(&d.allowed_values)?)
            .bind(d.default_value.to_json())
            .bind(&d.description)
            .bind(wire(&d.lifecycle)?)
            .bind(wire(&d.governance)?)
            .bind(d.expose_to_client)
            .bind(&d.review_after)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "UPDATE fw_feature_flags SET in_code = FALSE, updated_at = now()
             WHERE in_code AND NOT (flag_key = ANY($1))",
        )
        .bind(&keys)
        .execute(&mut *tx)
        .await?;
        raise_revision(&mut tx).await?;
        tx.commit().await
    }

    async fn read(&self) -> Result<Snapshot, sqlx::Error> {
        // The revision first: what is written after it is read again at the next refresh.
        let revision: Option<i64> = sqlx::query_scalar(
            "SELECT revision FROM fw_feature_flag_revisions WHERE singleton = 1",
        )
        .fetch_optional(self.db.pool())
        .await?;
        let rows: Vec<(String, String, bool, Option<Value>, Value, String)> = sqlx::query_as(
            "SELECT flag_key, value_type, killed, default_override, rules, salt
             FROM fw_feature_flags ORDER BY flag_key",
        )
        .fetch_all(self.db.pool())
        .await?;
        let overrides: Vec<(String, String, Option<Value>, Value, bool)> = sqlx::query_as(
            "SELECT flag_key, client_id, value, sub_rules, locked
             FROM fw_feature_flag_overrides",
        )
        .fetch_all(self.db.pool())
        .await?;
        let mut by_flag: BTreeMap<String, BTreeMap<String, ClientOverride>> = BTreeMap::new();
        for (flag, client, value, sub_rules, locked) in overrides {
            let of_client = ClientOverride {
                client_identifier: String::new(),
                locked,
                value: value.filter(|v| !v.is_null()),
                sub_rules: rules(sub_rules)?,
            };
            by_flag.entry(flag).or_default().insert(client, of_client);
        }
        let mut flags = Vec::with_capacity(rows.len());
        for (key, value_type, killed, default_value, global, salt) in rows {
            flags.push(FlagState {
                value_type: serde_json::from_value::<ValueType>(Value::String(value_type))
                    .map_err(decode)?,
                killed,
                default_value: default_value.filter(|v| !v.is_null()),
                salt,
                rules: rules(global)?,
                client_overrides: by_flag.remove(&key).unwrap_or_default(),
                key,
            });
        }
        Ok(Snapshot {
            application: self.application.clone(),
            revision: revision.unwrap_or(1).to_string(),
            flags,
        })
    }

    async fn write(&self, snapshot: &Snapshot) -> Result<(), String> {
        let failed = |e: sqlx::Error| format!("flags postgres save: {e}");
        let mut tx = self.db.pool().begin().await.map_err(failed)?;
        // Raising it first makes the writers of any language wait for each other.
        let raised = raise_revision(&mut tx).await.map_err(failed)?;
        let before = (raised - 1).to_string();
        if !snapshot.revision.is_empty() && snapshot.revision != before {
            return Err(format!(
                "flags postgres save: the flags are at revision {before}, not {}: load and change them again",
                snapshot.revision
            ));
        }
        for f in &snapshot.flags {
            let done = sqlx::query(
                "UPDATE fw_feature_flags
                 SET killed = $2, default_override = $3, rules = $4,
                     salt = CASE WHEN $5 = '' THEN salt ELSE $5 END,
                     version = version + 1, updated_at = now()
                 WHERE flag_key = $1",
            )
            .bind(&f.key)
            .bind(f.killed)
            .bind(&f.default_value)
            .bind(json(&f.rules).map_err(failed)?)
            .bind(&f.salt)
            .execute(&mut *tx)
            .await
            .map_err(failed)?;
            if done.rows_affected() == 0 {
                return Err(format!(
                    "flags postgres save: no flag {:?}; run sync_definitions at the start",
                    f.key
                ));
            }
            let clients: Vec<&str> = f.client_overrides.keys().map(String::as_str).collect();
            sqlx::query(
                "DELETE FROM fw_feature_flag_overrides
                 WHERE flag_key = $1 AND NOT (client_id = ANY($2))",
            )
            .bind(&f.key)
            .bind(&clients)
            .execute(&mut *tx)
            .await
            .map_err(failed)?;
            for (client, o) in &f.client_overrides {
                sqlx::query(
                    "INSERT INTO fw_feature_flag_overrides
                         (flag_key, client_id, value, sub_rules, locked, updated_at)
                     VALUES ($1, $2, $3, $4, $5, now())
                     ON CONFLICT (flag_key, client_id) DO UPDATE SET
                         value = EXCLUDED.value, sub_rules = EXCLUDED.sub_rules,
                         locked = EXCLUDED.locked, updated_at = EXCLUDED.updated_at,
                         version = fw_feature_flag_overrides.version + 1",
                )
                .bind(&f.key)
                .bind(client)
                .bind(&o.value)
                .bind(json(&o.sub_rules).map_err(failed)?)
                .bind(o.locked)
                .execute(&mut *tx)
                .await
                .map_err(failed)?;
            }
        }
        tx.commit().await.map_err(failed)
    }
}

impl FlagStore for PostgresFlagStore {
    fn load<'a>(&'a self) -> BoxFuture<'a, Result<Snapshot, String>> {
        Box::pin(async move {
            self.read()
                .await
                .map_err(|e| format!("flags postgres load: {e}"))
        })
    }

    /// Writes the kill switches, defaults, rules and overrides of the snapshot's flags; other flags
    /// stay as they are. A snapshot that has a revision is refused when the flags changed since
    /// that revision. `client_identifier` has no column, so it is not kept.
    fn save<'a>(&'a self, snapshot: &'a Snapshot) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(self.write(snapshot))
    }
}

/// Raises the revision and tells the readers, in the caller's transaction; returns the new one.
async fn raise_revision(tx: &mut PgConnection) -> Result<i64, sqlx::Error> {
    let revision: i64 = sqlx::query_scalar(
        "INSERT INTO fw_feature_flag_revisions (singleton, revision, updated_at)
         VALUES (1, 2, now())
         ON CONFLICT (singleton) DO UPDATE SET
             revision = fw_feature_flag_revisions.revision + 1, updated_at = now()
         RETURNING revision",
    )
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("SELECT pg_notify('fw_flags_changed', $1)")
        .bind(revision.to_string())
        .execute(&mut *tx)
        .await?;
    Ok(revision)
}

fn json<T: serde::Serialize>(value: &T) -> Result<Value, sqlx::Error> {
    serde_json::to_value(value).map_err(|e| sqlx::Error::Encode(e.into()))
}

/// The contract's name of an enum value, such as `KILL_SWITCH`.
fn wire<T: serde::Serialize>(value: &T) -> Result<String, sqlx::Error> {
    Ok(json(value)?.as_str().unwrap_or_default().to_owned())
}

fn rules(raw: Value) -> Result<Vec<Rule>, sqlx::Error> {
    serde_json::from_value(raw).map_err(decode)
}

fn decode(e: serde_json::Error) -> sqlx::Error {
    sqlx::Error::Decode(e.into())
}
