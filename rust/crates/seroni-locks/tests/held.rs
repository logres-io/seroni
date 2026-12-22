//! What `with_lock` answers, and when, while the store is slow or silent (locks contract section
//! 4, "held throughout means held throughout"). Time is tokio's paused clock.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // as tests (clippy.toml)

use std::future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;

use seroni_core::BoxFuture;
use seroni_locks::{
    Lease, LeaseLength, Lock, LockKey, LockName, LockStore, LockStoreError, MaxWait, WithLock,
};
use tokio::time::{self, Instant};

/// How the store answers one call.
#[derive(Clone, Copy)]
enum Answer {
    After(Duration, bool),
    Never,
}

const AT_ONCE: Answer = Answer::After(Duration::ZERO, true);

struct Scripted {
    refresh: Answer,
    release: Answer,
    refreshes: AtomicU32,
    released: AtomicBool,
}

impl Scripted {
    fn lock(refresh: Answer, release: Answer) -> (Lock, Arc<Self>) {
        let store = Arc::new(Self {
            refresh,
            release,
            refreshes: AtomicU32::new(0),
            released: AtomicBool::new(false),
        });
        (Lock::new(Arc::<Self>::clone(&store)), store)
    }
}

async fn answer(a: Answer) -> Result<bool, LockStoreError> {
    match a {
        Answer::After(d, value) => {
            time::sleep(d).await;
            Ok(value)
        }
        Answer::Never => future::pending().await,
    }
}

impl LockStore for Scripted {
    fn try_acquire<'a>(
        &'a self,
        _key: &'a str,
        _owner: &'a str,
        _lease_ms: i64,
    ) -> BoxFuture<'a, Result<Option<i64>, LockStoreError>> {
        Box::pin(async { Ok(Some(1)) })
    }

    fn refresh<'a>(
        &'a self,
        _key: &'a str,
        _owner: &'a str,
        _fence: i64,
        _lease_ms: i64,
    ) -> BoxFuture<'a, Result<bool, LockStoreError>> {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
        Box::pin(answer(self.refresh))
    }

    fn release<'a>(
        &'a self,
        _key: &'a str,
        _owner: &'a str,
        _fence: i64,
    ) -> BoxFuture<'a, Result<bool, LockStoreError>> {
        self.released.store(true, Ordering::SeqCst);
        Box::pin(answer(self.release))
    }

    fn expire_now<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), LockStoreError>> {
        Box::pin(async { Ok(()) })
    }
}

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

/// Runs `action` under a lease of 300 ms, refreshed at 100 ms; fails instead of hanging.
async fn under_lease<T>(lock: &Lock, action: impl AsyncFnOnce(&Lease) -> T) -> WithLock<T> {
    let key = LockKey::service(&LockName::of("slow-store"));
    let lease = LeaseLength::new(ms(300)).unwrap();
    time::timeout(
        Duration::from_secs(60),
        lock.with_lock(&key, lease, MaxWait::ZERO, action),
    )
    .await
    .expect("with_lock hangs on the store")
    .unwrap()
}

#[tokio::test(start_paused = true)]
async fn the_action_goes_on_while_a_refresh_is_outstanding() {
    let (lock, store) = Scripted::lock(Answer::Never, AT_ONCE);
    let started = Instant::now();
    let result = under_lease(&lock, async |_l: &Lease| time::sleep(ms(200)).await).await;
    assert_eq!(result, WithLock::Completed(()));
    assert_eq!(started.elapsed(), ms(200));
    assert_eq!(store.refreshes.load(Ordering::SeqCst), 1);
    assert!(store.released.load(Ordering::SeqCst));
}

#[tokio::test(start_paused = true)]
async fn an_unanswered_refresh_loses_the_lock_at_the_leases_deadline() {
    let (lock, _store) = Scripted::lock(Answer::Never, AT_ONCE);
    let started = Instant::now();
    let result = under_lease(&lock, async |l: &Lease| {
        l.lost().cancelled().await;
        "stopped"
    })
    .await;
    assert_eq!(result, WithLock::Lost(Some("stopped")));
    assert_eq!(started.elapsed(), ms(300));
}

#[tokio::test(start_paused = true)]
async fn a_slow_refresh_that_answers_in_time_keeps_the_lock() {
    let (lock, store) = Scripted::lock(Answer::After(ms(50), true), AT_ONCE);
    let result = under_lease(&lock, async |_l: &Lease| time::sleep(ms(990)).await).await;
    assert_eq!(result, WithLock::Completed(()));
    assert_eq!(store.refreshes.load(Ordering::SeqCst), 6);
}

#[tokio::test(start_paused = true)]
async fn an_action_that_ends_after_the_deadline_was_not_held_throughout() {
    let (lock, _store) = Scripted::lock(AT_ONCE, AT_ONCE);
    // an action that does not yield: no refresh could be sent while it ran
    let result = under_lease(&lock, async |_l: &Lease| {
        time::advance(ms(400)).await;
        "late"
    })
    .await;
    assert_eq!(result, WithLock::Lost(Some("late")));
}

#[tokio::test(start_paused = true)]
async fn a_release_that_finds_the_lease_gone_is_a_loss() {
    let (lock, _store) = Scripted::lock(AT_ONCE, Answer::After(Duration::ZERO, false));
    let result = under_lease(&lock, async |_l: &Lease| "done").await;
    assert_eq!(result, WithLock::Lost(Some("done")));
}

#[tokio::test(start_paused = true)]
async fn a_release_that_is_never_answered_does_not_hold_up_the_result() {
    let (lock, _store) = Scripted::lock(AT_ONCE, Answer::Never);
    let started = Instant::now();
    let result = under_lease(&lock, async |_l: &Lease| "done").await;
    assert_eq!(result, WithLock::Completed("done"));
    assert!(started.elapsed() <= ms(300), "{:?}", started.elapsed());
}
