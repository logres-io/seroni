//! PostgreSQL for the framework (database contract): named instances on sqlx pools, a start-up
//! ping and a health check per instance, the framework's own migration runner on
//! `fw_schema_history` (shared with the Java framework, so either implementation accepts a
//! database the other migrated), and the transaction type the use-case runner writes in.
//!
//! The instances are named in code (`DatabaseModule::with_instances`, `main` by default) and their
//! keys are ordinary settings, given in `.env` or the environment:
//!
//! ```text
//! DATABASE_INSTANCES_MAIN_URL=postgres://localhost:5432/app   # postgres://, postgresql:// or jdbc:postgresql://
//! DATABASE_INSTANCES_MAIN_USERNAME=app
//! DATABASE_INSTANCES_MAIN_PASSWORD=                           # a secret: .env.local or the environment
//! DATABASE_INSTANCES_MAIN_POOL_MAX=10
//! ```

mod database;
pub mod migrations;
mod sql;
mod time;
mod url;

pub use database::{
    DatabaseDeclared, DatabaseModule, Databases, Db, DbError, JoinedGuard, JoinedTx, ReadConn,
    Reader, Tx,
};
pub use sql::number_placeholders;
pub use time::{PgDate, PgTimestamp, PgTimestamptz};
pub use url::parse_url;
