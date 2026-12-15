//! Circuit breaker state machine (`docs/contracts/resilience.md` section 1).

use std::collections::VecDeque;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::error::ClientErrorKind;

/// Circuit breaker policy (resilience contract section 1.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CircuitBreakerPolicy {
    /// Percentage (`1..=100`, default `50`) of window attempts that must fail to open the breaker.
    pub failure_rate_threshold: u32,
    /// Minimum attempts in the window before judging failure rate (`1..=1000`, default `10`).
    pub minimum_attempts: usize,
    /// Sliding window capacity (`minimum_attempts..=1000`, default `50`).
    pub window_size: usize,
    /// Maximum age of window entries (`1s..=1h`, default `60s`).
    pub window_age: Duration,
    /// Initial open period (`100ms..=1h`, default `10s`).
    pub open_duration: Duration,
    /// Maximum open period after exponential doubling (`open_duration..=1h`, default `2m`).
    pub max_open_duration: Duration,
    /// Concurrent probes permitted while half-open (`1..=100`, default `1`).
    pub half_open_probes: usize,
    /// Probe successes required to close the breaker (`1..=100`, default `3`).
    pub successes_to_close: usize,
    /// HTTP status codes (`500..=599`) counted as failures (default `[500, 502, 503, 504]`).
    pub failure_statuses: Vec<u16>,
    off: bool,
}

impl Default for CircuitBreakerPolicy {
    fn default() -> Self {
        Self::default_policy()
    }
}

impl CircuitBreakerPolicy {
    /// Contract default policy.
    pub fn default_policy() -> Self {
        Self {
            failure_rate_threshold: 50,
            minimum_attempts: 10,
            window_size: 50,
            window_age: Duration::from_secs(60),
            open_duration: Duration::from_secs(10),
            max_open_duration: Duration::from_secs(120),
            half_open_probes: 1,
            successes_to_close: 3,
            failure_statuses: vec![500, 502, 503, 504],
            off: false,
        }
    }

    /// Disabled circuit breaker policy.
    pub const fn disabled() -> Self {
        Self {
            failure_rate_threshold: 50,
            minimum_attempts: 10,
            window_size: 50,
            window_age: Duration::from_secs(60),
            open_duration: Duration::from_secs(10),
            max_open_duration: Duration::from_secs(120),
            half_open_probes: 1,
            successes_to_close: 3,
            failure_statuses: Vec::new(),
            off: true,
        }
    }

    /// Reports whether the breaker is enabled.
    pub const fn is_enabled(&self) -> bool {
        !self.off
    }

    /// Validates all contract bounds.
    pub fn validate(&self) -> Result<(), String> {
        if self.off {
            return Ok(());
        }
        if !(1..=100).contains(&self.failure_rate_threshold) {
            return Err(format!(
                "circuit breaker failure_rate_threshold must be 1..=100, was {}",
                self.failure_rate_threshold
            ));
        }
        if !(1..=1000).contains(&self.minimum_attempts) {
            return Err(format!(
                "circuit breaker minimum_attempts must be 1..=1000, was {}",
                self.minimum_attempts
            ));
        }
        if self.window_size < self.minimum_attempts || self.window_size > 1000 {
            return Err(format!(
                "circuit breaker window_size must be {}..=1000, was {}",
                self.minimum_attempts, self.window_size
            ));
        }
        let one_sec = Duration::from_secs(1);
        let one_hour = Duration::from_secs(3600);
        let hundred_ms = Duration::from_millis(100);
        if self.window_age < one_sec || self.window_age > one_hour {
            return Err("circuit breaker window_age must be 1s..=1h".to_owned());
        }
        if self.open_duration < hundred_ms || self.open_duration > one_hour {
            return Err("circuit breaker open_duration must be 100ms..=1h".to_owned());
        }
        if self.max_open_duration < self.open_duration || self.max_open_duration > one_hour {
            return Err("circuit breaker max_open_duration must be open_duration..=1h".to_owned());
        }
        if !(1..=100).contains(&self.half_open_probes) {
            return Err(format!(
                "circuit breaker half_open_probes must be 1..=100, was {}",
                self.half_open_probes
            ));
        }
        if !(1..=100).contains(&self.successes_to_close) {
            return Err(format!(
                "circuit breaker successes_to_close must be 1..=100, was {}",
                self.successes_to_close
            ));
        }
        for &st in &self.failure_statuses {
            if !(500..=599).contains(&st) {
                return Err(format!(
                    "circuit breaker failure_statuses must be 500..=599, was {st}"
                ));
            }
        }
        Ok(())
    }

    /// Classifies an attempt's result (either an HTTP status or a transport failure kind).
    pub fn classify(&self, status: Option<u16>, kind: Option<ClientErrorKind>) -> CircuitOutcome {
        if let Some(k) = kind {
            return match k {
                ClientErrorKind::Connect | ClientErrorKind::Timeout | ClientErrorKind::Io => {
                    CircuitOutcome::Failure
                }
                ClientErrorKind::Canceled | ClientErrorKind::Closed => CircuitOutcome::Neutral,
                ClientErrorKind::ResponseTooLarge
                | ClientErrorKind::Decode
                | ClientErrorKind::Auth
                | ClientErrorKind::UnexpectedStatus
                | ClientErrorKind::CircuitOpen => CircuitOutcome::Success,
            };
        }
        if let Some(st) = status {
            if st == 429 {
                return CircuitOutcome::Neutral;
            }
            if self.failure_statuses.contains(&st) {
                return CircuitOutcome::Failure;
            }
        }
        CircuitOutcome::Success
    }
}

/// State of a circuit breaker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CircuitState {
    /// Admits requests and records outcomes.
    Closed,
    /// Refuses requests until the open period expires.
    Open,
    /// Admits up to `half_open_probes` probes to test recovery.
    HalfOpen,
}

impl CircuitState {
    /// Contract name (`CLOSED`, `OPEN`, `HALF_OPEN`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "CLOSED",
            Self::Open => "OPEN",
            Self::HalfOpen => "HALF_OPEN",
        }
    }
}

impl Display for CircuitState {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.as_str())
    }
}

/// Outcome recorded for an admitted attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CircuitOutcome {
    /// Upstream answered cleanly.
    Success,
    /// Upstream failed (transport failure or configured 5xx).
    Failure,
    /// Ignored by the failure rate calculation (`429`, caller cancellation, closed client).
    Neutral,
}

impl CircuitOutcome {
    /// Vector label (`success`, `failure`, `neutral`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Failure => "failure",
            Self::Neutral => "neutral",
        }
    }
}

/// State transition notification emitted to [`CircuitObserver`].
#[derive(Debug, Clone)]
pub struct CircuitChange {
    /// Named service.
    pub service: String,
    /// Previous state.
    pub from: CircuitState,
    /// New state.
    pub to: CircuitState,
    /// Window attempt count when opening (`0` otherwise).
    pub attempts: usize,
    /// Window failure count when opening (`0` otherwise).
    pub failures: usize,
    /// Open period when opening (`None` otherwise).
    pub open_for: Option<Duration>,
    /// True when triggered by [`CircuitBreaker::reset`].
    pub reset: bool,
}

/// Observer notified on circuit transitions and refusals (invoked outside the internal lock).
pub trait CircuitObserver: Send + Sync + 'static {
    /// Called after a state transition.
    fn on_change(&self, change: CircuitChange);
    /// Called whenever an attempt is refused by an open or saturated half-open breaker.
    fn on_refused(&self, service: &str);
}

/// Permit returned by [`CircuitBreaker::acquire`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CircuitPermit {
    generation: u64,
    probe: bool,
}

impl CircuitPermit {
    /// Reports whether this permit is a half-open probe.
    pub const fn is_probe(self) -> bool {
        self.probe
    }
}

/// Result of [`CircuitBreaker::acquire`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcquireOutcome {
    /// Normal closed-state permit.
    Normal(CircuitPermit),
    /// Half-open probe permit.
    Probe(CircuitPermit),
    /// Refused; `retry_after` is present when the breaker is `OPEN` and knows when the open
    /// window ends (`None` when `HALF_OPEN` and probe slots are full).
    Refused {
        /// Remaining open duration when known.
        retry_after: Option<Duration>,
    },
}

/// Monotonic millisecond clock function (used by deterministic tests).
pub type MillisClock = Arc<dyn Fn() -> i64 + Send + Sync>;

struct WindowEntry {
    at_ms: i64,
    failed: bool,
}

struct BreakerState {
    state: CircuitState,
    generation: u64,
    open_until_ms: i64,
    opens: u32,
    probes: usize,
    successes: usize,
    window: VecDeque<WindowEntry>,
}

/// Thread-safe circuit breaker implementing resilience contract section 1.
#[derive(Clone)]
pub struct CircuitBreaker {
    service: String,
    policy: CircuitBreakerPolicy,
    clock: MillisClock,
    observer: Option<Arc<dyn CircuitObserver>>,
    inner: Arc<Mutex<BreakerState>>,
}

impl CircuitBreaker {
    /// Creates a circuit breaker backed by the system monotonic clock.
    pub fn new(
        service: impl Into<String>,
        policy: CircuitBreakerPolicy,
        observer: Option<Arc<dyn CircuitObserver>>,
    ) -> Result<Self, String> {
        let origin = Instant::now();
        let clock: MillisClock =
            Arc::new(move || i64::try_from(origin.elapsed().as_millis()).unwrap_or(i64::MAX));
        Self::with_clock(service, policy, clock, observer)
    }

    /// Creates a circuit breaker with an explicit monotonic millisecond clock (for tests).
    pub fn with_clock(
        service: impl Into<String>,
        policy: CircuitBreakerPolicy,
        clock: MillisClock,
        observer: Option<Arc<dyn CircuitObserver>>,
    ) -> Result<Self, String> {
        policy.validate()?;
        Ok(Self {
            service: service.into(),
            policy,
            clock,
            observer,
            inner: Arc::new(Mutex::new(BreakerState {
                state: CircuitState::Closed,
                generation: 0,
                open_until_ms: 0,
                opens: 0,
                probes: 0,
                successes: 0,
                window: VecDeque::new(),
            })),
        })
    }

    /// Returns this breaker's policy.
    pub const fn policy(&self) -> &CircuitBreakerPolicy {
        &self.policy
    }

    /// Returns the current state without triggering an open -> half-open transition.
    pub fn state(&self) -> CircuitState {
        if !self.policy.is_enabled() {
            return CircuitState::Closed;
        }
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).state
    }

    /// Attempts to acquire a permit for one outbound attempt.
    pub fn acquire(&self) -> AcquireOutcome {
        if !self.policy.is_enabled() {
            return AcquireOutcome::Normal(CircuitPermit {
                generation: 0,
                probe: false,
            });
        }
        let now = (self.clock)();
        let mut changes = Vec::new();
        let outcome = {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.state == CircuitState::Open && now >= st.open_until_ms {
                changes.push(self.transition(&mut st, CircuitState::HalfOpen));
            }
            match st.state {
                CircuitState::Closed => AcquireOutcome::Normal(CircuitPermit {
                    generation: st.generation,
                    probe: false,
                }),
                CircuitState::Open => {
                    let wait_ms = (st.open_until_ms - now).max(0) as u64;
                    AcquireOutcome::Refused {
                        retry_after: Some(Duration::from_millis(wait_ms)),
                    }
                }
                CircuitState::HalfOpen => {
                    if st.probes < self.policy.half_open_probes {
                        st.probes += 1;
                        AcquireOutcome::Probe(CircuitPermit {
                            generation: st.generation,
                            probe: true,
                        })
                    } else {
                        AcquireOutcome::Refused { retry_after: None }
                    }
                }
            }
        };
        self.notify(changes);
        if matches!(outcome, AcquireOutcome::Refused { .. })
            && let Some(obs) = &self.observer
        {
            obs.on_refused(&self.service);
        }
        outcome
    }

    /// Records the outcome of a previously acquired [`CircuitPermit`].
    pub fn record(&self, permit: CircuitPermit, outcome: CircuitOutcome) {
        if !self.policy.is_enabled() {
            return;
        }
        let now = (self.clock)();
        let mut changes = Vec::new();
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if permit.generation != st.generation {
                return;
            }
            if permit.probe && st.state == CircuitState::HalfOpen {
                st.probes = st.probes.saturating_sub(1);
                match outcome {
                    CircuitOutcome::Success => {
                        st.successes += 1;
                        if st.successes >= self.policy.successes_to_close {
                            changes.push(self.close_breaker(&mut st));
                        }
                    }
                    CircuitOutcome::Failure => {
                        changes.push(self.open_breaker(&mut st, now, 0, 0));
                    }
                    CircuitOutcome::Neutral => {}
                }
            } else if !permit.probe
                && st.state == CircuitState::Closed
                && outcome != CircuitOutcome::Neutral
            {
                st.window.push_back(WindowEntry {
                    at_ms: now,
                    failed: outcome == CircuitOutcome::Failure,
                });
                while st.window.len() > self.policy.window_size {
                    st.window.pop_front();
                }
                if outcome == CircuitOutcome::Failure {
                    let age_ms = i64::try_from(self.policy.window_age.as_millis()).unwrap_or(0);
                    let cutoff = now.saturating_sub(age_ms);
                    let mut count = 0_usize;
                    let mut failures = 0_usize;
                    for e in &st.window {
                        if e.at_ms > cutoff {
                            count += 1;
                            if e.failed {
                                failures += 1;
                            }
                        }
                    }
                    if count >= self.policy.minimum_attempts
                        && (failures as u128) * 100
                            >= u128::from(self.policy.failure_rate_threshold) * (count as u128)
                    {
                        changes.push(self.open_breaker(&mut st, now, count, failures));
                    }
                }
            }
        }
        self.notify(changes);
    }

    /// Manually resets the breaker to `CLOSED`, clearing window history and open backoff.
    pub fn reset(&self) {
        if !self.policy.is_enabled() {
            return;
        }
        let change = {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let from = st.state;
            st.opens = 0;
            st.window.clear();
            st.open_until_ms = 0;
            let mut ch = self.transition(&mut st, CircuitState::Closed);
            if from != CircuitState::Closed {
                ch.reset = true;
                Some(ch)
            } else {
                None
            }
        };
        if let Some(ch) = change {
            self.notify(vec![ch]);
        }
    }

    fn open_breaker(
        &self,
        st: &mut BreakerState,
        now_ms: i64,
        attempts: usize,
        failures: usize,
    ) -> CircuitChange {
        st.opens = st.opens.saturating_add(1);
        let mut dur = self.policy.open_duration;
        for _ in 1..st.opens {
            if dur >= self.policy.max_open_duration {
                break;
            }
            dur = dur.saturating_mul(2);
        }
        dur = dur.min(self.policy.max_open_duration);
        let dur_ms = i64::try_from(dur.as_millis()).unwrap_or(i64::MAX);
        st.open_until_ms = now_ms.saturating_add(dur_ms);
        st.window.clear();
        let mut ch = self.transition(st, CircuitState::Open);
        ch.attempts = attempts;
        ch.failures = failures;
        ch.open_for = Some(dur);
        ch
    }

    fn close_breaker(&self, st: &mut BreakerState) -> CircuitChange {
        st.opens = 0;
        st.window.clear();
        self.transition(st, CircuitState::Closed)
    }

    fn transition(&self, st: &mut BreakerState, to: CircuitState) -> CircuitChange {
        let ch = CircuitChange {
            service: self.service.clone(),
            from: st.state,
            to,
            attempts: 0,
            failures: 0,
            open_for: None,
            reset: false,
        };
        st.state = to;
        st.generation = st.generation.wrapping_add(1);
        st.probes = 0;
        st.successes = 0;
        ch
    }

    fn notify(&self, changes: Vec<CircuitChange>) {
        if let Some(obs) = &self.observer {
            for ch in changes {
                obs.on_change(ch);
            }
        }
    }
}
