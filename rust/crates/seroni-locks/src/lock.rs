//! The user-facing lock: owner tokens, deadlines, waiting with backoff, `with_lock` (locks
//! contract sections 2 and 4), written once over any driver.

use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;
use std::{fmt, ptr};

use futures::FutureExt;
use rand::Rng;
use tokio::time::{self, Instant};
use tokio_util::sync::CancellationToken;

use crate::key::{LockKey, MAX_FUNNEL_SLOTS, MIN_FUNNEL_SLOTS};
use crate::lease::{Acquire, Lease, LeaseLength, MaxWait, Refresh, Release, WithLock};
use crate::store::{LockStore, LockStoreError};

const BACKOFF_START: Duration = Duration::from_millis(10);
const BACKOFF_MAX: Duration = Duration::from_millis(250);
const REFRESH_RETRY_MAX: Duration = Duration::from_millis(250);
/// Bounds the release; the rest of the lease bounds it too, since the lock is free after that.
const RELEASE_TIMEOUT: Duration = Duration::from_secs(10);

/// One named lock instance over a driver. Cloning shares it.
#[derive(Clone)]
pub struct Lock {
    store: Arc<dyn LockStore>,
}

impl fmt::Debug for Lock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Lock")
    }
}

fn owner_token() -> String {
    let bytes: [u8; 16] = rand::rng().random();
    hex::encode(bytes)
}

impl Lock {
    /// A lock over a driver.
    #[must_use]
    pub fn new(store: Arc<dyn LockStore>) -> Self {
        Self { store }
    }

    fn own(&self, lease: &Lease) -> Result<(), LockStoreError> {
        if ptr::addr_eq(Arc::as_ptr(&lease.store), Arc::as_ptr(&self.store)) {
            Ok(())
        } else {
            Err(LockStoreError::ForeignLease)
        }
    }

    /// Tries once to take the lock.
    ///
    /// # Errors
    ///
    /// When the store fails.
    pub async fn try_acquire(
        &self,
        key: &LockKey,
        lease: LeaseLength,
    ) -> Result<Acquire, LockStoreError> {
        let owner = owner_token();
        let sent_at = Instant::now();
        match self
            .store
            .try_acquire(key.stored(), &owner, lease.millis())
            .await?
        {
            None => Ok(Acquire::Busy),
            Some(fence) => Ok(Acquire::Acquired(Lease {
                key: key.clone(),
                owner: Arc::from(owner),
                fence,
                deadline: sent_at + lease.get(),
                store: Arc::clone(&self.store),
                lost: CancellationToken::new(),
            })),
        }
    }

    /// Takes the lock, retrying with backoff (10 ms doubling to 250 ms, with jitter) until it is
    /// acquired or the wait is used up. Dropping the future abandons the wait.
    ///
    /// # Errors
    ///
    /// When the store fails.
    pub async fn acquire(
        &self,
        key: &LockKey,
        lease: LeaseLength,
        max_wait: MaxWait,
    ) -> Result<Acquire, LockStoreError> {
        let started = Instant::now();
        let mut backoff = BACKOFF_START;
        loop {
            let result = self.try_acquire(key, lease).await?;
            if matches!(result, Acquire::Acquired(_)) {
                return Ok(result);
            }
            let left = max_wait.get().saturating_sub(started.elapsed());
            if left.is_zero() {
                return Ok(result);
            }
            let jittered = rand::rng().random_range(backoff / 2..=backoff);
            time::sleep(jittered.min(left).max(Duration::from_millis(1))).await;
            backoff = (backoff * 2).min(BACKOFF_MAX);
        }
    }

    /// Extends a lease; acts only while it has not expired on the store's clock.
    ///
    /// # Errors
    ///
    /// When the store fails, or the lease is from another lock.
    pub async fn refresh(
        &self,
        lease: &Lease,
        length: LeaseLength,
    ) -> Result<Refresh, LockStoreError> {
        self.own(lease)?;
        let sent_at = Instant::now();
        if self
            .store
            .refresh(
                lease.key.stored(),
                &lease.owner,
                lease.fence,
                length.millis(),
            )
            .await?
        {
            Ok(Refresh::Refreshed(Lease {
                deadline: sent_at + length.get(),
                ..lease.clone()
            }))
        } else {
            Ok(Refresh::Lost)
        }
    }

    /// Releases a lease so the next acquire can succeed at once; acts only while it has not
    /// expired on the store's clock.
    ///
    /// # Errors
    ///
    /// When the store fails, or the lease is from another lock.
    pub async fn release(&self, lease: &Lease) -> Result<Release, LockStoreError> {
        self.own(lease)?;
        if self
            .store
            .release(lease.key.stored(), &lease.owner, lease.fence)
            .await?
        {
            Ok(Release::Released)
        } else {
            Ok(Release::NotHeld)
        }
    }

    /// Test hook: expires the key's current lease at once in the store.
    ///
    /// # Errors
    ///
    /// When the store fails.
    pub async fn expire_now(&self, key: &LockKey) -> Result<(), LockStoreError> {
        self.store.expire_now(key.stored()).await
    }

    /// Runs `action` while holding the lock (locks contract section 4), refreshing the lease every
    /// third of its length.
    ///
    /// If a refresh finds the lease lost, or none succeeds before the local deadline (they fail, or
    /// the store does not answer), the lock is lost: `lease.lost()` is cancelled, the action is
    /// polled once more (a cooperative action can return then, giving `Lost(Some(value))`), and
    /// otherwise its future is dropped (`Lost(None)`), which stops the work at its next `.await`
    /// (design decision 15). When the action ends with the lock held, the lock is released, waiting
    /// at most 10 s (a release failure is logged). An action that ended after the local deadline, or
    /// whose release finds the lease gone, is `Lost(Some(value))` too. The action's own errors are
    /// its value: `T` is usually a `Result`.
    ///
    /// # Errors
    ///
    /// When the store fails while acquiring.
    pub async fn with_lock<T>(
        &self,
        key: &LockKey,
        lease: LeaseLength,
        max_wait: MaxWait,
        action: impl AsyncFnOnce(&Lease) -> T,
    ) -> Result<WithLock<T>, LockStoreError> {
        let Acquire::Acquired(first) = self.acquire(key, lease, max_wait).await? else {
            return Ok(WithLock::NotAcquired);
        };
        Ok(self.run_with_lease(first, lease, action).await)
    }

    /// Tries once to acquire one of `slots` funnel slots (`1..=100`) on `key` (resilience
    /// contract section 2a), starting at a random slot and wrapping around.
    ///
    /// # Errors
    ///
    /// [`LockStoreError::InvalidArgument`] when `slots` is outside `1..=100` or the longest slot
    /// key exceeds 200 characters; [`LockStoreError::Unavailable`] when the store fails.
    pub async fn try_acquire_funnel(
        &self,
        key: &LockKey,
        slots: usize,
        lease: LeaseLength,
    ) -> Result<Acquire, LockStoreError> {
        let slot_keys = validate_funnel_slots(key, slots)?;
        self.try_acquire_slots(&slot_keys, lease).await
    }

    /// Acquires one of `slots` funnel slots, retrying with the lock backoff until a slot is
    /// acquired or `max_wait` elapses.
    ///
    /// # Errors
    ///
    /// [`LockStoreError::InvalidArgument`] for invalid `slots` or key length;
    /// [`LockStoreError::Unavailable`] when the store fails.
    pub async fn acquire_funnel(
        &self,
        key: &LockKey,
        slots: usize,
        lease: LeaseLength,
        max_wait: MaxWait,
    ) -> Result<Acquire, LockStoreError> {
        let slot_keys = validate_funnel_slots(key, slots)?;
        let started = Instant::now();
        let mut backoff = BACKOFF_START;
        loop {
            let result = self.try_acquire_slots(&slot_keys, lease).await?;
            if matches!(result, Acquire::Acquired(_)) {
                return Ok(result);
            }
            let left = max_wait.get().saturating_sub(started.elapsed());
            if left.is_zero() {
                return Ok(result);
            }
            let jittered = rand::rng().random_range(backoff / 2..=backoff);
            time::sleep(jittered.min(left).max(Duration::from_millis(1))).await;
            backoff = (backoff * 2).min(BACKOFF_MAX);
        }
    }

    /// Runs `action` while holding one of `slots` funnel slots, refreshing and releasing the
    /// slot's lease exactly as [`Self::with_lock`] does.
    ///
    /// # Errors
    ///
    /// [`LockStoreError::InvalidArgument`] for invalid `slots` or key length;
    /// [`LockStoreError::Unavailable`] when acquiring fails.
    pub async fn with_funnel<T>(
        &self,
        key: &LockKey,
        slots: usize,
        lease: LeaseLength,
        max_wait: MaxWait,
        action: impl AsyncFnOnce(&Lease) -> T,
    ) -> Result<WithLock<T>, LockStoreError> {
        let Acquire::Acquired(first) = self.acquire_funnel(key, slots, lease, max_wait).await?
        else {
            return Ok(WithLock::NotAcquired);
        };
        Ok(self.run_with_lease(first, lease, action).await)
    }

    async fn try_acquire_slots(
        &self,
        slot_keys: &[LockKey],
        lease: LeaseLength,
    ) -> Result<Acquire, LockStoreError> {
        let n = slot_keys.len();
        let start = rand::rng().random_range(0..n);
        for offset in 0..n {
            let k = &slot_keys[(start + offset) % n];
            let res = self.try_acquire(k, lease).await?;
            if matches!(res, Acquire::Acquired(_)) {
                return Ok(res);
            }
        }
        Ok(Acquire::Busy)
    }

    /// The action and the next refresh run side by side in one task, so a store that is slow to
    /// answer never holds the action up.
    async fn run_with_lease<T>(
        &self,
        first: Lease,
        lease: LeaseLength,
        action: impl AsyncFnOnce(&Lease) -> T,
    ) -> WithLock<T> {
        let mut current = first.clone();
        let mut run = pin!(action(&first));
        loop {
            tokio::select! {
                value = &mut run => {
                    return if self.held_to_the_end(&current).await {
                        WithLock::Completed(value)
                    } else {
                        WithLock::Lost(Some(value))
                    };
                }
                refreshed = self.refresh_in_time(&current, lease) => match refreshed {
                    Some(next) => current = next,
                    None => break,
                },
            }
        }
        first.lost.cancel();
        WithLock::Lost(run.now_or_never())
    }

    /// Waits a third of the lease, then refreshes it, trying again while the store fails: the new
    /// lease, or `None` when the lock is lost, which it is at the lease's local deadline whatever
    /// the store is doing then.
    async fn refresh_in_time(&self, current: &Lease, length: LeaseLength) -> Option<Lease> {
        let period = (length.get() / 3).max(Duration::from_millis(1));
        let retry = period.clamp(Duration::from_millis(10), REFRESH_RETRY_MAX);
        let attempts = async {
            let mut wait = period;
            loop {
                time::sleep(wait).await;
                // an action that did not yield may have run past the deadline before this could
                // wake: the lease was not held throughout, whatever a refresh would answer now
                if current.expired_locally() {
                    tracing::warn!(key = %current.key(), "lock lost: its lease ran out before it could be refreshed");
                    return None;
                }
                match self.refresh(current, length).await {
                    Ok(Refresh::Refreshed(next)) => return Some(next),
                    Ok(Refresh::Lost) => return None,
                    Err(e) => {
                        tracing::warn!(key = %current.key(), error = %e, "refreshing lock failed; will retry until its deadline");
                        wait = retry;
                    }
                }
            }
        };
        time::timeout_at(current.deadline, attempts)
            .await
            .unwrap_or_else(|_| {
                tracing::warn!(key = %current.key(), "lock lost: no refresh succeeded until the lease deadline");
                None
            })
    }

    /// Releases the lease after the action, and says whether the lock was held until then. A
    /// release that fails or is not answered says nothing about that: the lease runs out by itself.
    async fn held_to_the_end(&self, lease: &Lease) -> bool {
        if lease.expired_locally() {
            tracing::warn!(key = %lease.key(), "lock lost: its lease ran out before the work ended");
            return false;
        }
        let limit = lease.remaining().min(RELEASE_TIMEOUT);
        match time::timeout(limit, self.release(lease)).await {
            Ok(Ok(Release::Released)) => true,
            Ok(Ok(Release::NotHeld)) => {
                tracing::warn!(key = %lease.key(), "lock lost: it was not held any more when it was released");
                false
            }
            Ok(Err(e)) => {
                tracing::warn!(key = %lease.key(), error = %e, "could not release lock");
                true
            }
            Err(_) => {
                tracing::warn!(key = %lease.key(), "could not release lock: the store did not answer in time");
                true
            }
        }
    }
}

fn validate_funnel_slots(key: &LockKey, slots: usize) -> Result<Vec<LockKey>, LockStoreError> {
    if !(MIN_FUNNEL_SLOTS..=MAX_FUNNEL_SLOTS).contains(&slots) {
        return Err(LockStoreError::InvalidArgument(format!(
            "funnel slots must be {MIN_FUNNEL_SLOTS} to {MAX_FUNNEL_SLOTS}, got {slots}"
        )));
    }
    let mut keys = Vec::with_capacity(slots);
    for slot in 0..slots {
        let k = key
            .funnel_slot(slot)
            .map_err(|e| LockStoreError::InvalidArgument(e.to_string()))?;
        keys.push(k);
    }
    Ok(keys)
}
