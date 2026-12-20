//! Repositories (write-path contract section 2): written by the application, with explicit SQL.

use seroni_core::ClientId;
use seroni_db::{DbError, Reader, Tx};

use crate::aggregate::{Aggregate, Loaded, VersionCheck};

/// Stores one aggregate type.
///
/// - `find` filters by `client_id` and returns the row's client and version in a [`Loaded`]. It
///   reads through the [`Reader`] it is handed, one statement per [`Reader::conn`], and never
///   through a database handle of its own: in a run joined to a caller's transaction the reader is
///   that transaction's connection, so `find` sees what the caller wrote, and a handle of its own
///   would not. Outside a use case a handler calls `find(&db.reader(), ...)`.
/// - `insert` stores version 1.
/// - `update` writes `SET version = v.next ... WHERE id = ? AND client_id = ? AND version =
///   v.expected`, then the children, and returns the root update's row count (0 means stale).
/// - `delete` is `DELETE ... WHERE id = ? AND client_id = ? AND version = v.expected`, returning
///   the row count.
///
/// Implementations write `async fn`; the futures must be `Send`.
#[diagnostic::on_unimplemented(
    message = "`{Self}` is not a `Repository<{A}>`",
    label = "implement `seroni_usecase::Repository<{A}>` with checked SQL",
    note = "repositories filter every read/write by `client_id` and guard `update`/`delete` with `WHERE ... AND version = v.expected`"
)]
pub trait Repository<A: Aggregate>: Send + Sync {
    /// Loads an aggregate of the client, or none.
    fn find(
        &self,
        db: &Reader<'_>,
        client: &ClientId,
        id: &A::Id,
    ) -> impl Future<Output = Result<Option<Loaded<A>>, DbError>> + Send;

    /// Inserts a new aggregate with version 1.
    fn insert(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &A,
    ) -> impl Future<Output = Result<(), DbError>> + Send;

    /// Updates a loaded aggregate; returns the root row count.
    fn update(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &A,
        version: VersionCheck,
    ) -> impl Future<Output = Result<u64, DbError>> + Send;

    /// Deletes a loaded aggregate; returns the root row count.
    fn delete(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &A,
        version: VersionCheck,
    ) -> impl Future<Output = Result<u64, DbError>> + Send;
}
