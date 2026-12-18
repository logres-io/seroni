# Contract: circuit breakers and concurrency limits

Status: **approved 2026-12-02; built in Go and Java the same day** (Go first, then Java); built in TypeScript
2026-12-14 to 2026-12-17 (section 4). Proposed 2026-12-01; the
owner's rulings on the open questions are in section 7. Owner asked whether the framework has a good circuit
breaker and concurrency control built in. It has neither: the HTTP client retries with backoff and
caps connections per host ([HTTP client](http-client.md) sections 3 and 5a), and routes can be
rate limited ([rate limiting](rate-limiting.md)), but nothing fails fast when a consumed service is
down, and nothing caps how many requests the application runs at once. This contract adds both,
and a limit shared by the whole fleet.

Three parts, independent of each other:

1. **A circuit breaker per consumed service** in the HTTP client (section 1).
2. **A concurrency limit for HTTP routes**: a middleware that caps the requests running at once,
   with a short bounded queue, and sheds the rest (section 2).
3. **A fleet-wide concurrency limit** (a funnel): at most N holders of a named piece of work across
   every replica, on the locks capability (section 2a).

Owner ruling 2026-12-02: **Go is built first**, then Java. For this contract Go writes the vector
file and Java compares against it (section 5), the reverse of the usual order. Rust has neither an
HTTP client nor an HTTP server crate yet, so parts 1 and 2 do not apply there (section 4).

## 1. Circuit breaker (HTTP client)

### 1.1 Model

A breaker belongs to one `ServiceClient` (Go: `*httpclient.Service`): one consumed service, one
base URL, one breaker. It is in-process state; replicas do not share it (each learns on its own,
which takes `minimumAttempts` attempts, section 1.2). The breaker sees **attempts** (one exchange
each, retries included), not requests.

Three states:

| State | An attempt is | Leaves when |
|---|---|---|
| `CLOSED` | admitted; its outcome is recorded in the window | the window trips (section 1.3) → `OPEN` |
| `OPEN` | refused (`CIRCUIT_OPEN`) without contacting the service | the open period ends → `HALF_OPEN`, on the next attempt |
| `HALF_OPEN` | admitted as a **probe** while fewer than `halfOpenProbes` probes are in flight, otherwise refused | `successesToClose` probe successes → `CLOSED`; one probe failure → `OPEN` again |

### 1.2 Policy

`CircuitBreakerPolicy` (Java record with builder; Go struct), set in code like the retry policy
(config-and-code contract section 3.9):

| Field | Default | Range | Meaning |
|---|---|---|---|
| `failureRateThreshold` | `50` | 1 to 100 (percent) | trip when this share of the window's attempts failed |
| `minimumAttempts` | `10` | 1 to 1000 | never trip on fewer attempts in the window |
| `windowSize` | `50` | `minimumAttempts` to 1000 | the window keeps the last this-many outcomes |
| `windowAge` | `60s` | 1 s to 1 h | outcomes older than this are ignored, so a quiet service is not judged on old failures |
| `openDuration` | `10s` | 100 ms to 1 h | the first open period |
| `maxOpenDuration` | `2m` | `openDuration` to 1 h | the open period doubles on each re-open without a close in between, up to this |
| `halfOpenProbes` | `1` | 1 to 100 | probes in flight at once while half-open |
| `successesToClose` | `3` | 1 to 100 | probe successes (in a row) that close the breaker |
| `failureStatuses` | `500, 502, 503, 504` | statuses 500 to 599 | response statuses that count as failures |

`CircuitBreakerPolicy.defaults()` (Go `DefaultCircuitBreaker()`) is the table;
`CircuitBreakerPolicy.none()` (Go `NoCircuitBreaker()`) turns the breaker off. A value out of range
fails when the client is built (Java `IllegalArgumentException`, Go an error from `NewService`;
through the adapter, a start-up problem naming the client).

**Where it is on.** In the bare library the default is `none()`: existing code behaves as before.
In the framework adapter (`HttpClientModule`, Go `httpclient/module`) every client gets
`defaults()` unless its options say otherwise (owner ruling 2026-12-02).

### 1.3 Outcomes and the algorithm

Each admitted attempt ends with one outcome:

- **failure**: `CONNECT`, `TIMEOUT` or `IO`; or a response whose status is in `failureStatuses`.
- **neutral** (neither): `429` (the service is up and asking callers to slow down; the retry policy
  and `Retry-After` handle it, and the platform router treats a 429 the same way);
  `CANCELED`/`INTERRUPTED` (the caller gave up, which says nothing about the service); the engine
  closed.
- **success**: every other response, `4xx` included (the service answered). `RESPONSE_TOO_LARGE` is
  a success: the service answered.

`AUTH` failures never reach the breaker: the attempt's permit is taken **immediately before the
exchange**, after the auth strategy has produced its header. The token request of the
client-credentials strategy goes to another URL and does not pass through the breaker.

The algorithm, exactly (the vectors in section 5 pin it). Time is the client's monotonic clock.
Each state change increments a **generation**; a permit carries the generation it was issued in.

- **acquire(now)**
  - `CLOSED`: a normal permit.
  - `OPEN`: if `now < openUntil`, refused with `retryAfter = openUntil - now`. Otherwise the state
    becomes `HALF_OPEN` (probes in flight 0, successes 0) and the step below applies.
  - `HALF_OPEN`: if probes in flight `< halfOpenProbes`, a probe permit (probes in flight + 1);
    otherwise refused with no `retryAfter`.
- **record(permit, outcome, now)**
  - A permit from an earlier generation is ignored, except that a probe permit still releases its
    slot if its generation is current.
  - **Normal permit, `CLOSED`:** a neutral outcome is not recorded. Otherwise `(now, outcome)` is
    appended to the window (the oldest dropped beyond `windowSize`). On a **failure only**, the
    window is evaluated: take the entries with `time > now - windowAge`; if there are at least
    `minimumAttempts` and `failures * 100 >= failureRateThreshold * count`, the breaker **opens**.
  - **Probe permit, `HALF_OPEN`:** the slot is released. Success: successes + 1, and at
    `successesToClose` the breaker **closes**. Failure: the breaker **opens**. Neutral: nothing
    else.
- **open**: `opens = opens + 1`; `openUntil = now + min(openDuration * 2^(opens - 1),
  maxOpenDuration)`; the window is cleared.
- **close**: `opens = 0`; the window is cleared.

### 1.4 With retries and the 401 repeat

A permit is taken before **every** attempt, retries and the repeat after a `401` included (http-client
contract sections 3 and 4).

- Refused before the first attempt: the request fails with `CIRCUIT_OPEN` (section 1.5).
- Refused before a later attempt (the breaker opened during the request's own retries): the request
  ends **as if its attempts had run out**: the last response is returned, or the last failure
  thrown. The caller sees the service's own answer, not a breaker error.
- A retry's backoff wait is not shortened or lengthened by the breaker.

### 1.5 The failure

A new failure kind: Java `HttpClientException.Kind.CIRCUIT_OPEN`, Go `httpclient.KindCircuitOpen`
(string and metric label `circuit_open`). The message is `<service> <METHOD> <path template>:
circuit open`. The exception carries the wait until the next probe when the breaker knows it
(Java `Optional<Duration> retryAfter()`, Go `(*Error).RetryAfter() (time.Duration, bool)`): known
while `OPEN`, absent while `HALF_OPEN` with every probe slot taken. A `CIRCUIT_OPEN` failure is never
retried. `sendJson` / `ReceiveJSON` raise it unchanged.

There is no fallback API: the caller decides what an unavailable service means, as for any other
failure kind.

### 1.6 Inspecting and resetting

`ServiceClient.circuit()` (Go `(*Service).Circuit()`) returns the breaker's view: `state()`
(`CLOSED`, `OPEN`, `HALF_OPEN`) and `reset()` (to `CLOSED`, window and opens cleared, new
generation). With `none()` the state is always `CLOSED` and `reset()` does nothing. `reset()` is for
operators and tests; nothing in the framework calls it.

### 1.7 The adapter: options, metrics, health, logs

- **Options:** `HttpClientOptions.withCircuitBreaker(CircuitBreakerPolicy)` (Go
  `httpclient.CircuitBreaker(policy)` as a `ServiceOption`), next to the retry policy. Code, not
  configuration; an application that wants the numbers tunable declares its own settings.
- **Metrics** (background-and-metrics contract), per client with a breaker on:
  - `fw_http_client_circuit_state{service}`: a gauge, `0` closed, `1` open, `2` half-open;
  - `fw_http_client_circuit_opened_total{service}`: each transition to `OPEN`;
  - `fw_http_client_circuit_rejected_total{service}`: each refused attempt. A refused attempt is
    not an attempt, so it is **not** counted in `fw_http_client_requests_total` or the duration timer.
  - `unregister`/`replace` drop these series as they drop the existing client series (http-client
    contract section 5a).
- **Health:** a check `http-client:<name>` per client with a breaker on, **informational**
  (core contract section 1): `UP` when `CLOSED`, `DOWN` with the reason `circuit open` or
  `circuit half-open` otherwise. It is never critical: taking a replica out of the load balancer
  because a service it calls is down spreads the outage. There is no option to make it critical.
- **Logs:** `WARN` on each open (service, attempts and failures in the window, the open period),
  `INFO` on close. Refusals are counted, not logged.

### 1.8 A refusal that reaches a handler

Owner ruling 2026-12-02: when a handler fails with a `CIRCUIT_OPEN` failure it did not handle, the
error-mapping middleware answers **`503`** `{"error":"UNAVAILABLE","message":"a service this
request needs is unavailable"}` with `Retry-After` (the failure's wait in whole seconds, rounded up,
at least 1; `1` when the wait is not known), instead of `500 INTERNAL`. The cause is logged at
`WARN` with the correlation id, as an `INTERNAL` cause is.

- **Go:** `httpfw` declares `UnavailableError` (`error` plus `Unavailable() (retryAfter
  time.Duration, ok bool)`); `*httpclient.Error` implements it, with `ok` true only for
  `KindCircuitOpen`. `WriteError` checks it after `ServiceError` and before the `500`. `httpclient`
  does not import `httpfw` (the interface is structural).
- **Java:** `framework-httpclient` depends on no framework module, so the adapter module supplies
  the mapping through a registry in `framework-core`, `Unavailability`: modules register a
  `Detector` (`@Nullable Result detect(Throwable)`, `Result(@Nullable Duration retryAfter)`);
  `find(Throwable)` walks the cause chain (at most 10 deep) and the first answer wins.
  `HttpClientModule.boot` registers the detector for `CIRCUIT_OPEN`; `JettyHttpModule` hands the
  registry to `Routes.unavailability(...)`, and the error mapping consults it before the `500`. Any
  module may add a detector.
- A use case that catches the failure and returns its own error is answered with that error, as
  always.

## 2. Concurrency limits (HTTP routes)

### 2.1 Model

A **concurrency limiter** is a value with a name and a policy, built in code and held by the
application, like a rate limiter (rate-limiting contract section 1). One limiter may guard many
routes: they share its permits.

```java
ConcurrencyLimiter api = ConcurrencyLimiter.create("api", new ConcurrencyPolicy(200, 200, Duration.ofSeconds(1)));
routes.use(ConcurrencyLimit.by(api).build());
```

```go
api, err := concurrency.New("api", concurrency.Policy{MaxConcurrent: 200, MaxQueued: 200, MaxWait: time.Second})
limit, err := concurrency.Middleware(api)
```

- **Name:** `[a-z][a-z0-9_-]*`, at most 63 characters, as for rate limiters. It labels the metrics.
- **Policy** (`ConcurrencyPolicy`, Go `concurrency.Policy`):

| Field | Default | Range | Meaning |
|---|---|---|---|
| `maxConcurrent` | required | 1 to 100 000 | requests running at once |
| `maxQueued` | `maxConcurrent` | 0 to 100 000 | requests waiting for a permit; `0` = no queue |
| `maxWait` | `1s` | 1 ms to 60 s; ignored when `maxQueued` is 0 | how long a queued request waits |

The limit is per process. With several replicas each has its own permits (unlike the Redis rate
limiter there is no shared budget; section 6). It is static: no adaptive limit (section 6).

Packages: Java `io.flowcatalyst.framework.http.concurrency` in `framework-http`; Go
`github.com/flowcatalyst/framework/go/concurrency`.

### 2.2 Admission

For each request, in order:

1. **Per-key cap** (only when configured, section 2.3): if the key already has `maxPerKey` requests
   running or queued, answer `429` at once.
2. **A free permit and nobody queued:** the request runs.
3. **Queue has room** (`queued < maxQueued`): the request waits, **first in, first out**, up to
   `maxWait`. It runs when it reaches a permit; when the wait ends first, answer `503`.
4. **Queue full:** answer `503` at once.

The permit is held until the handler returns (Java: until the `Response` is produced; Go: until
`next` returns) and released on every path, panics and exceptions included. A request whose caller
goes away while it is queued (Go: its context ends; Java: when Jetty reports the connection
closed, if it does) leaves the queue and gets no answer; it is counted as `canceled`. A wait
the server cannot interrupt simply ends at `maxWait`.

When the server starts its drain (http contract section 8, Go `Server.IsDraining`), queued
requests stop waiting and get the drain's own `503 UNAVAILABLE`.

### 2.3 Per-key cap (fairness)

`ConcurrencyLimit.by(limiter).perKey(keyResolver, maxPerKey)` (Go `concurrency.PerKey(keyFunc,
max)`) caps what one key may hold, **running and queued together**, so one tenant cannot fill the
permits or the queue. Key resolvers are the rate-limiting ones (`KeyResolvers.client()`,
`principal()`, `clientAddress()`; Go `ratelimit.KeyFunc`), with the same rules: a null key shares one
bucket `-`, a key longer than 200 characters is replaced by its SHA-256. `maxPerKey` is 1 to
`maxConcurrent + maxQueued`. A key's entry exists only while it holds something, so memory is bounded
by the requests in the process.

### 2.4 Answers

| Situation | Status | Body | Headers |
|---|---|---|---|
| queue full, or waited `maxWait` | 503 | `{"error":"OVERLOADED","message":"the service is busy, try again shortly"}` | `Retry-After: 1` |
| per-key cap reached | 429 | `{"error":"CONCURRENCY_LIMITED","message":"too many concurrent requests"}` | `Retry-After: 1` |

Why 503 for overload and 429 only for the per-key cap: overload is the server's state, not the
caller's fault, while the per-key cap is a limit on that caller, like a rate limit. Both are retried
by the framework's own HTTP client (default `retryOnStatuses`) and by the platform router. The
router holds a `503` back for about 30 s and counts it as a failure of the endpoint, so an
overloaded application also slows platform deliveries; it honours a `429`'s `Retry-After` and
does not count it.

### 2.5 Where it runs

- As global middleware (`Routes.use`) it runs before routing and context resolution, so
  `perKey` with `client()` or `principal()` needs it as route middleware, as for rate limiting
  (rate-limiting contract section 3). Global placement is the usual one for a server-wide cap.
- **The framework's health and metrics endpoints are never limited**, whatever the placement: a busy
  replica must still answer its probes. Both servers register them on the module's own route
  table; each implementation must show by a test that an application's global middleware does not
  wrap that table.
- **Streaming routes** (server-sent events, http contract section 13.5) hold their permit for the
  whole stream. Do not put them under a limiter sized for short requests; give them their own
  limiter or none.
- **Platform receivers** (`/fc/dispatch`, scheduled jobs) may be limited, but the platform's dispatch
  pools already cap how fast deliveries arrive; size those first and treat the limiter as a safety net.
- Sizing: start near the database pool's `pool.max` (requests that need a connection beyond it only
  wait in the pool instead, with no bound and no answer), with a queue the size of a short burst.

### 2.6 Metrics and logs

- `fw_http_concurrency_in_flight{limiter}` and `fw_http_concurrency_queued{limiter}`: gauges;
- `fw_http_concurrency_rejected_total{limiter, reason}`: `reason` is `queue_full`,
  `wait_timeout`, `per_key` or `canceled`;
- `fw_http_concurrency_wait_seconds{limiter}`: a timer of the wait of each queued request that
  then ran.
- `WARN` when a limiter starts refusing, at most once a minute per limiter, with the counts since
  the last warning.

## 2a. Fleet-wide concurrency limit (funnel)

Owner ruling 2026-12-02: wanted now. **At most `slots` holders of one named piece of work at once,
across every replica**, for work that must be throttled fleet-wide (at most 5 exports at once, at
most 3 calls in flight to a partner that allows 3). It is Laravel's `Redis::funnel`, built on the
locks capability (locks contract), so it works with every lock driver (`database`, `redis`,
`memory`) and needs no new store code or schema.

### 2a.1 Model

A funnel of `slots` slots on a lock key `K` is the `slots` lock keys `K:slot:0` … `K:slot:<slots-1>`
(same scope as `K`; the name gets the suffix). Holding a slot is holding one of those locks, with a
lease, refresh and fencing token exactly as for any lock. **`:slot:<n>` is reserved**: an
application must not use lock names ending that way for anything else.

- `slots`: 1 to 100. The longest slot name (`<name>:slot:<slots-1>`) must fit the 200-character
  key-name limit (`IllegalArgumentException`, Go `ErrInvalidArgument`, otherwise).
- Every holder must use the **same `slots`** for a key. A holder using more slots than another lets
  more holders in than the other expects; the funnel cannot detect it.
- A slot's fencing token protects that slot, not a resource: a funnel limits load, it does not
  give exclusion. Use a plain lock for exclusion.

### 2a.2 Operations

| Java (`LockStore`) | Go (package `locks`) | Result |
|---|---|---|
| `tryAcquireFunnel(key, slots, lease)` | `(*Lock).TryAcquireFunnel(ctx, k, slots, lease)` | `Acquired(Lease)` (the slot's lease) or `Busy` |
| `acquireFunnel(key, slots, lease, maxWait)` | `(*Lock).AcquireFunnel(ctx, k, slots, lease, maxWait)` | as above, waiting |
| `withFunnel(key, slots, lease, maxWait, action)` | `locks.WithFunnel(ctx, l, k, slots, lease, maxWait, action)` | as `withLock` / `With` (locks contract section 4): `Completed`, `NotAcquired`, `Lost` |

The lease returned is an ordinary lease: `refresh` and `release` work on it unchanged.

- **Try:** take the slots in turn, starting at a **random** slot and wrapping, with `tryAcquire`;
  the first acquired wins. All busy: `Busy`. A store failure ends the try with that failure (the
  remaining slots are not tried).
- **Acquire with a wait:** repeat the try with the locks capability's backoff (10 ms doubling to
  250 ms, with jitter) until a slot is acquired or `maxWait` has passed (`Busy`). Cancellation and
  interrupts behave as in `acquire`.
- **With:** acquire with a wait, then run the action exactly as `withLock` does (refresh every
  `lease / 3`, the action's context cancelled on loss, release afterwards).

Waiters poll: there is **no queue and no fairness** between them, and a try costs up to `slots`
round trips to the store when the funnel is full. That is why `slots` is capped at 100.

## 3. API summary

| | Java | Go |
|---|---|---|
| breaker policy | `CircuitBreakerPolicy`, `.defaults()`, `.none()` | `CircuitBreakerPolicy`, `DefaultCircuitBreaker()`, `NoCircuitBreaker()` |
| set on a client | `ServiceOptions.Builder.circuitBreaker(p)`, `HttpClientOptions.withCircuitBreaker(p)` | `httpclient.CircuitBreaker(p)` (`ServiceOption`) |
| inspect | `ServiceClient.circuit()` → `state()`, `reset()` | `(*Service).Circuit()` → `State()`, `Reset()` |
| failure | `Kind.CIRCUIT_OPEN`, `retryAfter()` | `KindCircuitOpen`, `(*Error).RetryAfter()` |
| limiter | `ConcurrencyLimiter.create(name, ConcurrencyPolicy)` | `concurrency.New(name, Policy)` |
| middleware | `ConcurrencyLimit.by(l).perKey(r, n).build()` | `concurrency.Middleware(l, concurrency.PerKey(k, n), ...)` |
| unavailable in a handler | `core.Unavailability` detectors (section 1.8) | `httpfw.UnavailableError` |
| funnel | `LockStore.tryAcquireFunnel`, `acquireFunnel`, `withFunnel` | `(*Lock).TryAcquireFunnel`, `AcquireFunnel`, `locks.WithFunnel` |

Go options follow the rate-limiting package: `WithMetrics(registry)`, `WithLogger(log)`,
`WithClock(clock)` (tests).

## 4. Implementations

- **Go** first (owner ruling 2026-12-02): the breaker sits in `Service.execute` around
  `engine.exchange`, the limiter in the new `go/concurrency` package, the funnel in `go/locks`.
- **Java** second, against the Go-written vectors (section 5).
- **Rust:** parts 1 and 2 are not applicable until it has an HTTP client and an HTTP server crate.
  The funnel (section 2a) can be ported to `fw-locks` when wanted; it is not part of this build.
- **TypeScript:** built. The breaker is `CircuitBreaker` in `@seroni/httpclient` (it runs
  `conformance/httpclient/circuit-breaker.json`), the limiter `ConcurrencyLimiter`,
  `createConcurrencyLimiter` and the route middleware `concurrencyLimit` in `@seroni/http` (`503 OVERLOADED`
  as section 2.4 says, not the `429` of the earlier TypeScript design), and the funnel `Funnel` in `@seroni/locks`.

## 5. Conformance vectors

- `conformance/httpclient/circuit-breaker.json` (new directory), **written by hand and checked by
  the Go test** for this contract (Go is built first); Java's test only compares. In the newer vector format
  (`description`, `howToRun`): each case is a policy and a list of steps at given monotonic times,
  `acquire` (expect `normal`, `probe` or `refused` with `retryAfterMs` or none) and
  `record(permit, success | failure | neutral)` (expect the state after it). It covers: tripping at
  exactly `minimumAttempts` and the threshold, not tripping below either, `windowAge` dropping old
  failures, `windowSize` dropping the oldest, neutral outcomes ignored, the open period doubling and
  capped, half-open probe slots, a probe failure re-opening, closing after `successesToClose`, a stale
  permit ignored after `reset`, and the outcome table of section 1.3 (status and kind to outcome).
- The two answers of section 2.4 join the HTTP error vectors (`conformance/http/`).

The concurrency limiter's timing is not vectored; its tests are per implementation (section 6).

## 6. Not in scope

- **Adaptive concurrency limits** (gradient, AIMD): static limits first; add one only on a measured
  need.
- **A fleet-wide limit in the HTTP layer:** the funnel (section 2a) is for work, not requests; a
  request that needs one takes a slot in its handler.
- **Shared breaker state across replicas**, slow-call thresholds (timeouts already count),
  per-route breakers, and fallbacks.
- **Bulkheads per consumed service** beyond what exists: the connection cap per host
  (`max-connections-per-host`) and the breaker together cover it.

## 7. Owner rulings (2026-12-02)

1. **Breaker on by default in the adapter:** yes (`defaults()` for every configured and registered
   client, `none()` to opt out); the bare library stays off.
2. **`500` is a failure:** yes. The platform router does not count 500s; the difference is
   deliberate.
3. **`503 OVERLOADED` for a full queue:** yes.
4. **An uncaught `CIRCUIT_OPEN` answers `503 UNAVAILABLE` with `Retry-After`:** yes (section 1.8).
5. **A fleet-wide concurrency limit:** now (section 2a).
6. **Order:** Go first, then Java.

## 8. Tests

- **Breaker:** the vectors; against the local test server: a failing service trips it and later
  attempts are refused without a connection (the server counts none); retries stop at the refusal
  and return the last response; a `401` repeat takes a permit; `429` and caller cancellation are
  neutral; half-open admits one probe under concurrency (N callers, one reaches the server); it
  closes after `successesToClose`; `none()` never refuses; metrics, the health check (informational,
  `DOWN` while open) and series removal on `unregister`.
- **Concurrency limit:** with a handler that blocks on a latch: `maxConcurrent` run, `maxQueued`
  wait, the next is `503 OVERLOADED` at once; a queued request runs when a permit frees, in FIFO
  order; one waiting past `maxWait` gets `503`; per-key `429` while other keys still run; a panicking
  or throwing handler releases its permit; a cancelled queued request leaves the queue; the drain
  answers queued requests; health and metrics endpoints answer while the limiter is full; metrics
  and the rate-limited `WARN`. Go runs these under `-race`.
- **Unavailable mapping:** a handler returning (or wrapping) a `CIRCUIT_OPEN` failure is answered
  `503 UNAVAILABLE` with `Retry-After`; other client failures stay `500 INTERNAL`.
- **Funnel:** with the memory driver and in the lock contract suite (so `database` and `redis` run
  it too): `slots` holders at once and the next `Busy`; a released slot is taken by a waiter;
  concurrent acquirers never exceed `slots` (N goroutines or threads counting the holders); the
  suffix and `slots` limits; `withFunnel` refreshes and reports `Lost` as `withLock` does.

## 9. As built in Go (2026-12-02)

- **Breaker policy values.** `CircuitBreakerPolicy{}` (the zero struct) is invalid; `NoCircuitBreaker()`
  is a distinct value. `(CircuitBreakerPolicy).Enabled()` and `Validate()` are public.
- **Observation hook.** `httpclient.WithCircuitObserver(CircuitObserver)`: `CircuitChanged(CircuitChange)`
  (service, from, to, window attempts and failures, open period, whether a reset caused it) and
  `CircuitRefused(service)`, called outside the breaker's lock. The adapter's metrics, health check
  and logs are built on it. A re-open after a probe failure reports zero window counts (the window
  was cleared on the earlier open).
- **Lazy half-open.** `State()`, the gauge and the health check show `OPEN` until the next attempt
  finds the open period over (section 1.3 moves to `HALF_OPEN` only in `acquire`).
- **Clock.** The breaker reads the engine's clock (`fw.Clock`), so tests drive it with `fwtest.Clock`.
- **Series removal.** The Go adapter has no `unregister`/`replace` (http-client contract section 5a
  is Java-only), so there is nothing to drop; if Go gains them, the three circuit series and the
  `http-client:<name>` check go with the client.
- **Refusal on the 401 repeat.** It counts as a later attempt: the `401` is returned.
- **`Unavailable()`** returns `(0, true)` when the wait is unknown; `httpfw` answers `Retry-After: 1`.
- **Concurrency policy values.** `Policy.MaxQueued` `0` means the default (`MaxConcurrent`) and
  `concurrency.NoQueue` (`-1`) means no queue; `MaxWait` `0` means `1s`. `PerKey`'s cap is checked
  in `Middleware`; per-key counts belong to each middleware, permits and the `WARN` pacing to the
  limiter. The queued request's drain answer (`503 UNAVAILABLE`, `Connection: close`) is not counted
  in `fw_http_concurrency_rejected_total`.
- **Health exemption (section 2.5).** The build found that `httpfw.Compile` applied every global
  middleware to the server's own health and metrics routes too (true before this contract, for a
  global rate limiter as well). Fixed: the server's own route table marks its literal paths (and
  `HEAD` for each `GET`), and the dispatcher runs them without the application's global middleware.
  Tested in `go/concurrency/health_test.go` against a real server.
- **Funnel extras.** `locks.MinFunnelSlots`, `locks.MaxFunnelSlots` and `locks.FunnelSlotKey(k, n)`;
  `Acquire` and `AcquireFunnel` share one backoff loop.

## 10. As built in Java (2026-12-02)

- **Breaker:** `CircuitBreakerPolicy` (record; `defaults()`, `none()`, `builder()`, `enabled()`; ranges
  checked when built), `CircuitState`, `Circuit` (`enabled()`, `state()`, `reset()`),
  `CircuitObserver` (`changed(CircuitChange)`, `refused(service)`), `ServiceClient.circuit()`,
  `HttpClientException.Kind.CIRCUIT_OPEN` and `retryAfter()`. The state machine is package-private
  and reads the engine's monotonic clock. `ServiceOptions` without a breaker is "unset" (behaves as
  `none()`); `circuitBreakerSet()` lets the adapter tell it from an explicit `none()`. The Java
  vector test only reads `conformance/httpclient/circuit-breaker.json`.
- **Adapter:** `HttpClientOptions.withCircuitBreaker(p)` (the existing `withX` style); the series
  are dropped on `unregister`, `replace` and a scoped close (`Gauge.removeSeries` is new in
  `framework-core`). `Health` has no removal, so the `http-client:<name>` check stays registered
  once per name and reports `UP` when the client is gone; its reason reads
  `CircuitException: circuit open` because `Health` prefixes the exception class.
- **Concurrency:** `ConcurrencyPolicy(maxConcurrent, maxQueued, maxWait)` with `of(n)` and
  `withoutQueue(n)`, `ConcurrencyLimiter.create(name, policy)` (and with a `MonotonicClock`),
  `ConcurrencyLimit.by(limiter).perKey(resolver, max).metrics(metrics).build()`. The drain reaches a
  queued request through `DrainSignal` (`Request.drain()`, `Dispatcher.drain()`,
  `TestClient.beginDrain()`; `JettyHttpModule` calls it from `beforeDrain`). An interrupted waiter
  leaves the queue as `canceled` with `ClientDisconnectedException`; Jetty does not report a closed
  connection to a waiting request, so such a wait ends at `maxWait`.
- **Health exemption:** the same bug as Go (section 9) was there and is fixed the same way:
  `Routes.forServer(id)` registers routes whose literal paths (and `HEAD` for each `GET`) bypass the
  application's global middleware; `JettyHttpModule` registers health and metrics through it.
  `HealthExemptionTest` failed before the fix (`expected: 200 but was: 503`) and passes after.
- **Funnel:** `LockStore.tryAcquireFunnel`, `acquireFunnel`, `withFunnel`, `MIN_FUNNEL_SLOTS`,
  `MAX_FUNNEL_SLOTS`; `LockKey.funnelSlot(n)` and `LockKey.SLOT_SUFFIX`; the six funnel cases run in
  `LockStoreContract` on the memory, database and Redis drivers.
