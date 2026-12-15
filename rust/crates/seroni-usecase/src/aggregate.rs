//! Aggregates and their persistence state (Rust design section 1.6): the aggregate holds what its
//! rules need; the client and the version are the framework's, in [`Fresh`] and [`Loaded`].

use std::any;

use seroni_core::{ClientId, Context};

use crate::error::UseCaseError;

/// An aggregate: a domain value with an id.
#[diagnostic::on_unimplemented(
    message = "`{Self}` is not a domain `Aggregate`",
    label = "implement `seroni_usecase::Aggregate` for `{Self}`",
    note = "every aggregate root defines `type Id` and `fn id(&self) -> &Self::Id`; persistence state (`Fresh`/`Loaded`) and optimistic-locking `Version` travel outside the domain struct"
)]
pub trait Aggregate: Send + Sync {
    /// Its id type (usually `seroni_core::Id<Self>`).
    type Id: AsRef<str> + Send + Sync;

    /// Its id.
    fn id(&self) -> &Self::Id;

    /// The entity type in audit rows: by default the type's name without its module path (the
    /// Java simple class name).
    fn entity_type() -> &'static str
    where
        Self: Sized,
    {
        let full = any::type_name::<Self>();
        let base = full.split('<').next().unwrap_or(full);
        base.rsplit("::").next().unwrap_or(base)
    }
}

/// A stored aggregate's version: 1 after insert, plus one per update.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(i64);

impl Version {
    /// A version read from a row.
    ///
    /// # Errors
    ///
    /// When the stored value is below 1 (a corrupt row).
    pub fn stored(v: i64) -> Result<Self, VersionError> {
        if v >= 1 {
            Ok(Self(v))
        } else {
            Err(VersionError(v))
        }
    }

    /// The number.
    #[must_use]
    pub fn get(self) -> i64 {
        self.0
    }
}

/// A stored version below 1.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("a stored version must be at least 1, found {0}")]
pub struct VersionError(i64);

/// The optimistic-locking check the runner gives `update` and `delete`:
/// `... WHERE id = ? AND client_id = ? AND version = expected`, writing `next`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VersionCheck {
    /// The version the aggregate was loaded at.
    pub expected: Version,
    /// The version to write (`expected + 1`).
    pub next: Version,
}

/// An aggregate made in this attempt, for the context's client: inserted, version 1.
#[derive(Debug, Clone)]
pub struct Fresh<A> {
    pub(crate) value: A,
    pub(crate) client: ClientId,
}

impl<A> Fresh<A> {
    /// A new aggregate for the context's client (there is no other constructor).
    #[must_use]
    pub fn new(ctx: &Context, value: A) -> Self {
        Self {
            value,
            client: ctx.client().clone(),
        }
    }

    /// The aggregate.
    #[must_use]
    pub fn get(&self) -> &A {
        &self.value
    }
}

/// An aggregate a repository found: the row's client and version travel with it.
#[derive(Debug, Clone)]
pub struct Loaded<A> {
    pub(crate) value: A,
    pub(crate) client: ClientId,
    pub(crate) version: Version,
}

impl<A> Loaded<A> {
    /// What a repository's `find` returns: the client as the row holds it (so the runner can catch
    /// a `find` that forgot to filter by client), the stored version, the aggregate.
    #[must_use]
    pub fn new(client: ClientId, version: Version, value: A) -> Self {
        Self {
            value,
            client,
            version,
        }
    }

    /// The aggregate.
    #[must_use]
    pub fn get(&self) -> &A {
        &self.value
    }

    /// The row's client.
    #[must_use]
    pub fn client(&self) -> &ClientId {
        &self.client
    }

    /// The stored version.
    #[must_use]
    pub fn version(&self) -> Version {
        self.version
    }

    /// Checks that the loaded aggregate is still at the version the caller read.
    ///
    /// # Errors
    ///
    /// Returns `CONFLICT` / `STALE_AGGREGATE` (HTTP 409) when the stored version differs from
    /// `expected`.
    pub fn require_version(&self, expected: Version) -> Result<(), UseCaseError> {
        if self.version == expected {
            Ok(())
        } else {
            Err(UseCaseError::stale_aggregate(
                expected.get(),
                self.version.get(),
            ))
        }
    }

    /// Checks an optional caller-supplied version against the loaded aggregate.
    ///
    /// Returns `Ok(())` when `expected` is `None` or matches the stored version.
    ///
    /// # Errors
    ///
    /// Returns `CONFLICT` / `STALE_AGGREGATE` (HTTP 409) when `expected` is `Some(v)` and differs
    /// from the stored version.
    pub fn require_optional_version(&self, expected: Option<i64>) -> Result<(), UseCaseError> {
        match expected {
            None => Ok(()),
            Some(v) if v == self.version.get() => Ok(()),
            Some(v) => Err(UseCaseError::stale_aggregate(v, self.version.get())),
        }
    }

    /// The aggregate changed, keeping client and version (so the runner updates it).
    #[must_use]
    pub fn map(self, f: impl FnOnce(A) -> A) -> Self {
        Self {
            value: f(self.value),
            ..self
        }
    }

    /// As [`Loaded::map`], for a change that can be refused or that computes a second value.
    ///
    /// # Errors
    ///
    /// Whatever `f` returns.
    pub fn try_map<T, E>(self, f: impl FnOnce(A) -> Result<(A, T), E>) -> Result<(Self, T), E> {
        let Self {
            value,
            client,
            version,
        } = self;
        let (value, t) = f(value)?;
        Ok((
            Self {
                value,
                client,
                version,
            },
            t,
        ))
    }
}

/// Checks an optional caller-supplied expected version against an aggregate lookup result, for
/// create-or-update commands where an absent record has effective version `0`.
///
/// Returns `Ok(())` when `expected` is `None` or matches the current version (`0` when `current`
/// is `None`).
///
/// # Errors
///
/// Returns `CONFLICT` / `STALE_AGGREGATE` (HTTP 409) on mismatch.
pub fn require_version(
    expected: Option<i64>,
    current: Option<Version>,
) -> Result<(), UseCaseError> {
    let Some(asked) = expected else {
        return Ok(());
    };
    let actual = current.map_or(0, Version::get);
    if asked == actual {
        Ok(())
    } else {
        Err(UseCaseError::stale_aggregate(asked, actual))
    }
}

/// What `Plan::save` writes: an insert for a [`Fresh`] aggregate, an update for a [`Loaded`] one.
/// The type decides, not the version.
#[derive(Debug, Clone)]
pub enum Write<A> {
    /// Insert, version 1.
    Insert(Fresh<A>),
    /// Update, version + 1.
    Update(Loaded<A>),
}

impl<A> From<Fresh<A>> for Write<A> {
    fn from(f: Fresh<A>) -> Self {
        Self::Insert(f)
    }
}

impl<A> From<Loaded<A>> for Write<A> {
    fn from(l: Loaded<A>) -> Self {
        Self::Update(l)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Order(String);
    impl Aggregate for Order {
        type Id = String;
        fn id(&self) -> &String {
            &self.0
        }
    }

    #[test]
    fn entity_type_is_the_simple_name() {
        assert_eq!(Order::entity_type(), "Order");
        assert!(Version::stored(0).is_err());
    }

    #[test]
    fn require_version_checks_loaded_and_upsert_versions() {
        use crate::error::{ErrorKind, STALE_AGGREGATE};
        use seroni_core::ServiceError;

        let client = ClientId::new("acme").unwrap();
        let v3 = Version::stored(3).unwrap();
        let v2 = Version::stored(2).unwrap();
        let loaded = Loaded::new(client, v3, Order("ord-1".to_owned()));

        assert!(loaded.require_version(v3).is_ok());
        assert!(loaded.require_optional_version(None).is_ok());
        assert!(loaded.require_optional_version(Some(3)).is_ok());

        let err = loaded.require_version(v2).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::Conflict);
        assert_eq!(err.error_code(), &STALE_AGGREGATE);
        assert_eq!(err.http_status(), 409);
        assert_eq!(err.details().get("expected").map(String::as_str), Some("2"));
        assert_eq!(err.details().get("current").map(String::as_str), Some("3"));

        assert!(require_version(None, None).is_ok());
        assert!(require_version(Some(0), None).is_ok());
        assert!(require_version(Some(3), Some(v3)).is_ok());

        let absent = require_version(Some(1), None).unwrap_err();
        assert_eq!(absent.error_code(), &STALE_AGGREGATE);
        assert_eq!(
            absent.details().get("current").map(String::as_str),
            Some("0")
        );

        let stale = require_version(Some(1), Some(v3)).unwrap_err();
        assert_eq!(stale.error_code(), &STALE_AGGREGATE);
        assert_eq!(
            stale.details().get("expected").map(String::as_str),
            Some("1")
        );
    }
}
