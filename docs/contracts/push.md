# Contract: push to clients (server-sent events)

**Owner ruling 2026-12-18: a service publishes through the Logres push gateway and does not host
streams. Section 18 is the service side, for every language, and where it differs from an earlier
section it is the rule. Sections 3 to 8, 9.1, 11 and 14, and the host amendments of section 17, now
describe a host, and the only host is the gateway (built on the Go module).**

Status: **accepted 2026-11-08 (owner rulings in section 16). P1a built in Go (2026-11-08): the core
module (`go/push`), the A1 `postgres` driver, `usecase.Push`, tickets, the HTTP routes, the
conformance vectors and the A1 contract tests; amendments from that build in section 17. A2
(`redis`) built in Go the same day (`RedisStreamLog`; the contract tests run on both drivers;
amendment 10 of section 17). First local load test the same day; its four findings fixed in Go
(amendment 11 of section 17, 2026-11-08). The snapshot cursor (9.1) and the reset for an invalid
`Last-Event-ID` (amendments 12 and 13 of section 17, 2026-11-09). P2a built in Java (2026-11-09):
module `framework-push` (the core, the A1 `postgres` driver, `Plan.andPush`, tickets, the routes,
the four conformance vector files, the contract test suite of section 14 on A1; amendment 14 of
section 17). The Java Redis driver (A2) built the same day: module `framework-push-redis`, the contract
tests of section 14 on both drivers (amendment 15 of section 17). The framework changes the A4 platform
push gateway needs, built in Go (2026-11-09, amendment 16 of section 17): many applications in one
host, per-application stream limits, the optional `client` member of the subscribe body, `Handler`,
`Drain`, `ExternalMigrations`, `PublishBatch`. Readers: `PushStream` in the platform's `field-js` and `field-react-native`; not yet one in the shared UI
packages. Not yet: the load test on the target,
the Java side of amendment 16 and of `push.driver=platform`. `push.driver=platform`, the publish sink
for applications that use the gateway, is built in Go (2026-11-09, amendment 17 of section 17).
The A1 log is a table partitioned by day, with its ids from a counter row (2026-12-03, owner ruling,
amendment 18 of section 17): built in Go and in Java (`framework-push`, the same day), so a Java
host and a Go host of this version share a database again. The in-process watch says when it is open
(2026-12-04, amendment 19 of section 17), in Go and in Java.**
Drivers: `postgres` (A1) and
`redis` (A2), behind one contract. A platform push gateway (A4) is sketched in section 12 so that
nothing here rules it out.

An application pushes small messages to browsers, apps and field devices that are listening over
server-sent events. A push is not a domain event: it is whatever a screen needs to hear ("order 7
changed", "a job was assigned to you"). The transport is the framework's SSE stream (HTTP contract
section 13.5: `Last-Event-ID`, heartbeat, drain). This contract adds what a stream needs to be
robust with more than one instance: a push written in the same transaction as the change, one
ordered log every instance follows, replay after a reconnect, an answer for a client that was away
too long, topics with access rules, and backpressure.

**The guarantee.** A push is sent only if its transaction commits, and every committed push is
delivered to every stream subscribed to its topic, in log order, once, as long as the stream is
open or resumes within the retention window. A stream that resumes from further back gets a `reset`
event and reloads its state (section 7). The log is per host: ids from one host mean nothing to
another.

## 1. Topics and types

- **Topic:** `{application}:{segment}(:{segment})*`. The application segment is the application's
  code (`[a-z][a-z0-9-]*`, as permission codes); each further segment is `[0-9A-Za-z_.-]+`. At most
  255 characters, at least two segments. Examples: `fulfil:order:ord_0ABCDEFGH01`,
  `fulfil:store:12:dock`, `fulfil:user:prn_0ABC`. Every topic starts with its application's code,
  so topics from different applications never collide on a shared host (section 12).
- **Type:** `[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*`, at most 100 characters, for example
  `order.updated`. The types `reset`, `auth-expired`, `subscribed` and every type starting `fw.` are
  reserved (section 6).
- **Data:** a JSON object, at most `push.max-data-bytes` (default 16 KiB, at most 64 KiB) of UTF-8.
- **Signals, not state (default).** A push should say what changed (`{"orderId": "...",
  "version": 7}`); the client reads the state through the application's API, which applies its
  normal access checks and never shows a stale copy. A push may carry state when the data is fine
  for everyone allowed on the topic and fits the limit; that is the application's call, per topic.

Invalid topics, types or data are refused when the push is built (Java `IllegalArgumentException`;
Go the plan fails as `INTERNAL` / `INVALID_PUSH`, logged as a bug). The refusal codes (amended
2026-11-08, section 17): `TOPIC_INVALID`, `TYPE_INVALID`, `TYPE_RESERVED`, `DATA_INVALID` (not
JSON), `DATA_NOT_OBJECT`, `DATA_TOO_LARGE`. The data is stored as compact JSON (no whitespace), so
its `data` line on the wire is one line; the limit counts those bytes.

## 2. Publishing

A push is published in a transaction, always:

- **In a use case** (write-path contract section 3): `plan.andPush(Push.of(topic, type, data))`
  (Go `usecase.Push(topic, type, data)`). The runner writes it in the attempt's transaction, in plan
  order, at step 5 (step code `PUSH`). It is not an event: it is not audited, is never the use
  case's result and does not count toward "every plan carries an event". A failed attempt writes no
  push.
- **Outside a use case:** `Pushes.publish(tx, context, push)` (Go `pushes.Publish(ctx, tx, cx, p)`,
  a method of the built module, which knows `push.max-data-bytes` and the clock; `tx` is the
  `*database.Tx` a framework helper handed out, since 2026-12-20, where it was a `pgx.Tx`)
  inside a transaction the caller owns, or `Pushes.publish(context, push)` (Go
  `pushes.PublishAlone(ctx, cx, p)`) in its own transaction.

Each push records the `Context`'s client (section 5): the client is part of the push.

Writing a push inserts one row into `fw_push_outbox` and issues `pg_notify('fw_push_outbox', '')`.
Both are transactional: the row and the notification exist only if the transaction commits. The
outbox is always on the default database instance, whatever the driver.

```sql
-- module push, V0001__create_push_tables.sql
CREATE TABLE fw_push_outbox (
    id         BIGSERIAL PRIMARY KEY,
    topic      VARCHAR(255) NOT NULL,
    type       VARCHAR(100) NOT NULL,
    client     VARCHAR(100),             -- NULL: the platform client (section 5)
    data       TEXT NOT NULL,            -- the JSON object as written
    created_at TIMESTAMPTZ NOT NULL
);
```

## 3. The relay

One instance at a time, the **relay**, moves pushes from the outbox into the log. It is a background
loop (background contract section 1) gated by the lock `LockKey.service("push-relay")`, so the
fencing token protects it (locks contract section 3).

One run: take up to `push.relay.batch` (default 500) outbox rows in `id` order, append them to the
log in that order, delete them, commit (A1: one transaction; A2: append, then delete, section 4).
The relay runs when `fw_push_outbox` is notified and at least every `push.relay.interval` (default
1 s) in case a notification was missed.

The lock's lease is `push.relay.lease` (default 5 s), refreshed every third of it. A relay that
stops cleanly releases the lock, so another instance's relay takes over at once (a rolling deploy).
After a crash the lock is free when the lease ends: pushes committed meanwhile wait in the outbox
for up to the lease, then arrive, none lost.

**Why a relay.** Log ids must follow commit order: a client that has seen id 41 must never later
be owed an id 40. A sequence assigned when the row is inserted does not give that, because two
transactions can commit in the other order. The relay assigns log ids only to rows that are already
committed, one writer at a time (the lock admits one relay, and should two overlap the log's driver
makes the second wait: section 4), so the log has no gaps and never reorders. A row whose transaction
commits after the relay's read is simply picked up by a later run.

A push therefore reaches a stream about one relay run plus one hub wake-up after its commit (target
p99 under 250 ms, section 11).

## 4. The log and the drivers

The log holds, per push: the **id** (a positive increasing 64-bit integer, the SSE event id), the
topic, type, client, data, and the time it was logged. The driver decides where it lives
(`push.driver`):

| | A1 `postgres` (default) | A2 `redis` |
|---|---|---|
| log | table `fw_push_log` (below) on the default instance, partitioned by day on `logged_at`, with the one-row table `fw_push_log_head` | the Redis stream `fw:push` on `push.redis-instance` |
| id | the next ids of the counter `fw_push_log_head.last_id`, taken by the relay inside its transaction with an `UPDATE` of that row; the row's lock makes a second relay wait for the first, so the ids are unique, have no gaps, follow commit order and never start again (amendment 18) | the Redis entry id `ms-seq`, sent as `ms * 2^20 + seq` (seq below 2^20) |
| instances woken by | `pg_notify('fw_push_log', <highest id>)` in the relay's transaction | `XREAD BLOCK` on the stream |
| retention | a loop moves the retention edge `fw_push_log_head.trimmed_id` past the rows older than `push.retention`; no read returns a row at or below the edge. The rows themselves go when the partition manager drops their day's partition, once the day ended 24 h ago (amendment 18) | entries below the retention edge deleted by a loop with `XDEL` (not `XTRIM`: section 17.10) |
| relay step | take the ids, insert into the log and delete from the outbox, one transaction | `XADD` each row, then delete the rows; a crash between the two can add a row twice, so each entry carries the outbox id and the hub drops an outbox id it has already seen |

```sql
-- module push, V0002__partition_push_log.sql (V0001 created fw_push_log unpartitioned, with
-- PRIMARY KEY (id) and an index on logged_at; amendment 18 has the whole migration)
CREATE TABLE fw_push_log_head (
    one        BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (one),   -- one row only
    last_id    BIGINT NOT NULL,                                -- the highest id ever logged
    trimmed_id BIGINT NOT NULL DEFAULT 0                       -- the highest id retention has removed
);
CREATE TABLE fw_push_log (
    id         BIGINT NOT NULL,
    topic      VARCHAR(255) NOT NULL,
    type       VARCHAR(100) NOT NULL,
    client     VARCHAR(100),
    data       TEXT NOT NULL,
    logged_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (id, logged_at)
) PARTITION BY RANGE (logged_at);
-- and CHECK (id > N), N being last_id when the table was created (0 on a new database)
```

PostgreSQL requires the partition column in every unique key, so the primary key is `(id, logged_at)`
and does not guard the id by itself: the counter row does. The table has no partition of its own and
no DEFAULT partition: the application registers it with the partition manager (partitions contract;
Go `partitions.WithTable(push.LogTable())` and `push.LogPartitions(parts)`), and the module refuses
to start the `postgres` driver without that (amendment 18).

`push.retention` defaults to 24 h and is configurable from 10 minutes up to 24 h, never more (owner, 2026-11-08). Each driver passes the same contract tests and
conformance vectors (section 13); application code and clients cannot tell them apart.

## 5. Clients (tenants) and who receives what

Every push has the client of the context that wrote it. A stream belongs to one client (section 6).
A stream receives a push when the push's topic is one it subscribed to **and**:

- the push's client is the stream's client, or
- the push's client is the platform client (written as NULL): it goes to every stream subscribed
  to the topic, whatever the stream's client.

A stream opened in the platform client's context (an anchor tier user or a platform service)
receives the topic's pushes of every client. The client check is made for every push, on every
stream, after the topic match. Even if two clients' topics have the same name, one never hears
the other.

## 6. Subscribing and the stream

A client opens a stream in two steps. Both steps are the same on every host (A1, A2, A4).

**6.1 Subscribe.** `POST {base}/push/subscriptions`, JSON:

```json
{ "topics": ["fulfil:order:ord_1", "fulfil:user:prn_0ABC"], "tickets": ["<ticket>", "..."] }
```

The request is authenticated the application's usual way (session cookie with its CSRF rule,
bearer token, or a field token with DPoP), or not at all when the tickets grant every topic. Each
topic is granted when a **rule** (6.3) allows it for the request's `Context`, or a **ticket** (6.4)
grants it. The answer is `200`:

```json
{
  "streamToken": "<opaque>",
  "expiresAt": "2026-11-08T13:00:00Z",
  "granted": ["fulfil:order:ord_1"],
  "denied": [{ "topic": "fulfil:user:prn_0ABC", "code": "TOPIC_FORBIDDEN" }]
}
```

Other answers:
- `400 VALIDATION`: the body is malformed, a topic is invalid, there are more than `push.max-topics`
  topics (default 100), or a ticket is malformed.
- `401`: authentication was given and failed.
- `403 NO_TOPICS`: nothing was granted.

A denied topic is reported, never an error for the others. The stream token names the granted
topics, the stream's client, the principal (when there is one) and the expiry. The expiry is the
earliest of the credential's expiry (session, access token), every ticket's `stream-exp`, and
`push.stream.max-lifetime` (default 1 h). The token is signed by the host with `push.stream.secret`
(HMAC-SHA256), which every instance of the host shares. It is a capability to listen, nothing else.
*Amended 2026-11-19 ([token spelling](token-spelling.md)):* both parts of a stream token are canonical
base64url, else `401 STREAM_TOKEN_INVALID`.

**6.2 Listen.** `GET {base}/push/stream?st=<streamToken>`, with `Last-Event-ID` (header, or
`lastEventId` in the query) when resuming. This works from a browser `EventSource`, which cannot set
headers. The query parameter `st` is redacted in access logs. Answers:
- `401 STREAM_TOKEN_INVALID` / `STREAM_TOKEN_EXPIRED`: subscribe again.
- `200 text/event-stream`, with the SSE stream of HTTP contract section 13.5, as follows:
  1. A `subscribed` event: `{"granted": [...], "latest": <highest log id now>}`, without an id.
  2. If `Last-Event-ID` is given and still inside retention, every push after it on the granted
     topics (subject to section 5), in id order. If it is older than the oldest id kept, a `reset`
     event instead (section 7). Without `Last-Event-ID`, nothing from the past: the client loaded its
     state before subscribing.
  3. The live pushes, each once, in id order.

Each push is sent as:

```
id: 1042
event: order.updated
data: {"topic":"fulfil:order:ord_1","data":{"orderId":"ord_1","version":7}}

```

The `data` line is one JSON object: `topic` and `data`. The vectors (section 13) pin these bytes.

**6.3 Rules (declared in code, kept as data).** An application declares, per topic pattern, who may
subscribe without a ticket:

```java
push.topic("fulfil:order:{id}").requires("fulfil:order:view");      // any order of the stream's client
push.topic("fulfil:user:{principal}");                               // only your own
push.topic("fulfil:store:{id}:dock").requires("fulfil:dock:view");
push.topic("fulfil:announcements").requires("fulfil:app:use");
```

- A pattern's segments are literals or placeholders.
- `{principal}` must equal the context's principal id.
- `{client}` must equal the context's client.
- Any other `{name}` matches one segment.
- `requires(permission)` needs the permission in the context, and may be given more than once
  (all needed).
- A rule without a principal placeholder or `requires` is refused when declared, so no topic is
  open to anyone by accident; `publicTopic(pattern)` declares a deliberately open one.
- Rules are data, not callbacks, so a gateway can apply them as well (section 12). Anything a rule
  cannot express (this user may see order 7 but not order 8) is a ticket.

**6.4 Tickets.** A ticket is minted by the application, in its own endpoint, after its own access
check. It grants topics to whoever holds it, so it is short-lived and only minted for an
authenticated caller. Format: JWS compact, `alg` `EdDSA` (Ed25519), header `kid`. Claims:

| claim | meaning |
|---|---|
| `iss` | the application code (the topics' first segment must equal it) |
| `aud` | `fw-push` |
| `client` | the stream's client as the minting service names it (its `Context`'s client; the platform client's value for platform-wide). A host whose pushes name clients otherwise resolves it at subscribe (17.16, `TicketClientsFrom`) |
| `topics` | patterns as in 6.3, placeholders matching any one segment, at most 100 |
| `sub` | optional: the principal; recorded in the stream token, for logs |
| `cnf` | optional: `{"jkt": "<thumbprint>"}`, then the subscribe request must carry a DPoP proof with that key |
| `iat`, `exp` | `exp` at most 5 minutes after `iat`: the time to subscribe with it |
| `stream-exp` | optional: the latest the stream may live (default `exp` + `push.stream.max-lifetime`) |

`Pushes.ticket(context, topics...)` (Go `push.Ticket(cx, topics...)`) mints one with the key
`push.ticket.key` (secret). The host serves its public keys at `GET {base}/push/keys` (JWKS), the
current and the previous key during a rotation. A ticket from another application, with a bad
signature, an unknown `kid`, an expired `exp` or a topic outside `iss` grants nothing (the topic is
denied with `TICKET_INVALID`). Tickets from several applications in one request are each checked
against their own issuer's keys; an application host knows only its own (section 12 for A4).
*Amended 2026-11-19 ([token spelling](token-spelling.md)):* the three parts of a ticket are canonical
base64url; a ticket that is not is malformed (`400 VALIDATION`, amendment 17.6). A ticket minter of
an SDK of one's own must use a standard unpadded base64url encoder.

**6.4a The checked mint and the ticket route (owner ruling 2026-12-18).** Minting a ticket checks nothing
about who may read a topic: the ticket grants its topics to whoever holds it, and the gateway applies no
rule to a subscriber that presents only a ticket. An application that writes its own endpoint must
therefore check access itself, and one that forgets gives every signed-in caller every topic. So every
implementation offers the check ready-made, in two parts:

1. **The checked mint.** Given a `Context` and 1 to 100 topics, it mints a ticket only when every topic
   is a well-formed concrete topic of this application (no placeholder, no pattern) and is allowed, for
   that `Context`, by at least one of the application's declared rules (6.3, evaluated as the `rules`
   cases of `conformance/push/topics.json` fix). One topic that no rule allows refuses the whole request
   and nothing is minted. The plain mint (6.4) stays, for an application that does its own check: a
   ticket for a pattern, a ticket bound to a key, a stream expiry.
2. **The route.** `POST {prefix}/push/ticket`, the prefix being the service's API prefix (`/api` by
   default), body `{"topics": ["..."]}` of at most 64 KiB (65,536 bytes: 100 topics of 255 characters with
   their JSON, as the server-rendered UI's route), answer `200 {"ticket": "..."}` with
   `Cache-Control: no-store`.
   It is authenticated as the service's other routes are (a session or a bearer token gives the
   `Context`); under a cookie session the cross-origin guard of the sessions contract applies to it as
   to any other post. It calls the checked mint and nothing else.

   | answer | when |
   |---|---|
   | `400 VALIDATION` | the body is not that JSON; no topic or more than 100; a topic that is not a well-formed concrete topic of this application |
   | `401` | no `Context` |
   | `413` | a body over 64 KiB (the service's answer to any body over a route's limit) |
   | `403 TOPIC_FORBIDDEN` | a topic the declared rules do not allow this `Context`. The message names no topic |
   | `503` | the service has no ticket key (the answer of the plain mint) (an implementation whose service cannot start without a ticket key never answers it) |

   The server-rendered UI's ticket route ([server-rendered UI](server-rendered-ui.md) section 21 rule 4)
   is this route under the UI prefix: both call the checked mint.

   Go: the checked mint is `Pushes.TicketUnderRules(cx, topics...)`, whose refusals are the errors
   `ErrInvalidTicketTopic` and `ErrTopicForbidden` (and `ErrNoTicketKey`); the route is the table
   `Pushes.TicketRoutes()` (`TicketPrefix` for another prefix), whose handler `Pushes.ServeTicket` is
   also what `fwui` registers under the UI prefix. A Go service does not start without a ticket key, so
   only a multi-application host that mints nothing answers `503`.

   TypeScript (`@seroni/push-server`): the checked mint is `Pushes.checkedTicket(ctx, topics)`, which answers a
   `Result` whose refusal names the reason `INVALID_TOPIC` or `TOPIC_FORBIDDEN`; the route is
   `Pushes.routes()` (`prefix` for another prefix), which `PushListeners.create` of `@seroni/ui` registers under
   the UI prefix.
3. **A browser reader** gets its ticket from the route, and again when the reader asks for a new one;
   the ticket is held in memory only. `@seroni/push` has the request ready-made: `ticketsFromRoute()`
   is the reader's `getTickets` (a same-origin JSON post with the session cookie, redirects refused; a
   refusal is a `PushError` with the code `TICKET` and the status). The `<fc-push>` element makes the
   same request itself.
4. **Never logged, stored or put in a URL:** the ticket. A refusal is logged with the caller and the
   count of topics, never the topics' values (they may hold identifiers).
5. **Tests every implementation carries:** allowed topics give a ticket with the right claims; no
   `Context`; one refused topic among allowed ones refuses all; a topic of another application; a
   pattern or placeholder; no topic and 101 topics; a malformed body; a body over the limit; the header;
   the `rules` cases against the function the checked mint uses.

## 7. Reconnecting, resets and expiry

- **Resume:** a stream that drops is reopened with the same stream token and `Last-Event-ID`; the
  pushes in between are replayed (6.2 step 2). Clients reconnect after the `retry` (3 s) with
  jitter.
- **Reset:** when `Last-Event-ID` is older than the oldest id still kept, the host sends
  `event: reset` with `data: {"reason":"retention","latest":<id>}` and the id `latest`, then
  continues live. The client must reload its state from the API. A `Last-Event-ID` **higher** than
  the highest id the host has (the log was rebuilt, or the client talked to another host) gets the
  same reset with the reason `unknown-id`; so does a `Last-Event-ID` that is present but is not a
  non-negative integer (the host never starts such a stream live without telling the client). An
  empty value is no `Last-Event-ID`.
- **Expiry:** at the stream token's expiry the host sends `event: auth-expired`, data `{}`, and ends
  the stream. The client subscribes again (new token, new tickets if it used them) and resumes with
  its `Last-Event-ID`: nothing is lost. A stream token presented after its expiry is `401`.
- **Revocation:** a field login family revoked (sessions-and-login contract section 15.7) ends that
  principal's open streams with `auth-expired`. A session signed out does the same. Other credential
  changes take effect at the next subscribe, at most `push.stream.max-lifetime` later.

## 8. Backpressure and limits

- Each stream has a buffer of `push.stream.buffer` pushes (default 256). A stream that falls further
  behind is **ended** (no event; a slow client cannot get one). It resumes from its
  `Last-Event-ID` like any other drop. A slow client therefore never slows the others, and loses
  nothing within retention.
- Each instance keeps the most recent `push.recent` pushes (default 10 000) in memory and replays
  from there when it can, from the log only when it must. An instance reads the newest
  `push.recent` pushes of the log into that memory, in one read, before it serves (amended
  2026-11-08, section 17.11). After a deploy or a restart, thousands of clients resuming together
  are then served from memory, not the database, on the restarted instance as on one that stayed up;
  only a client away for longer than `push.recent` pushes reads the log, one page at a time.
- Limits, each refused with `429 PUSH_LIMIT` at subscribe:
  - `push.max-streams` per instance (default 50 000);
  - `push.max-streams-per-principal` (default 20).
- An instance that is draining (HTTP contract 13.1) ends its streams, all at once when the drain
  begins (not at each stream's next write or heartbeat), and answers no new subscribes or streams
  (`503`). Its clients reconnect to another instance after the `retry`, with jitter.

## 9. Clients (the SDKs)

The SDKs provide one reader per platform, all following sections 6 and 7:

- **TypeScript (web, Node) and field-js (React Native):**
  - subscribe with the caller's credentials (cookie, bearer, or DPoP through field-js) and
    tickets fetched from the application;
  - listen with `fetch` streaming (headers allowed) or `EventSource`, and keep the last id;
  - reconnect with jitter;
  - expose `onPush(topic, handler)`, `onReset()` and `onAuthExpired()` (resubscribe by default).
- **Server-rendered pages (Datastar):** the `<fc-push>` element, which subscribes from the browser and
  turns a push into a fragment reload ([server-rendered UI](server-rendered-ui.md) section 21; built in
  Go 2026-12-18).
- **Android (field-android):** the same reader in the foreground. In the background a device does
  not hold a stream: a mobile push notification (out of scope here) wakes it, and it resumes with
  its last id.

### 9.1 Snapshot with a cursor

A client loads its state through an ordinary read endpoint and then listens. A change committed
between the read and the listen would be missed. So the read endpoint also returns the push cursor
(a push log id, as a decimal string), and the client opens its first listen with it as
`Last-Event-ID`: it then receives every push after the cursor. Pushes are signals ("read X again"),
so a push for a change the snapshot already holds is harmless; a missed one is not.

- **The rule:** the host reads the cursor BEFORE it reads the state (before the read transaction
  takes its snapshot: in a REPEATABLE READ transaction before its first statement, in READ COMMITTED
  before the state query). Every push at or below the cursor was in the log when the cursor was
  read, and the relay logs a push only after the publishing transaction committed, so the change
  behind it is visible to a state read that starts afterwards. A change the snapshot lacks therefore
  has a push above the cursor.
- **A cursor that lags the log is correct** (more pushes are replayed), so a host may use its
  in-memory last id: no I/O. Go: `pushes.Cursor()`; `"0"` for an empty log, which replays everything
  after 0 (or resets with `retention` if the log has trimmed past it).
- The endpoint chooses the field name; `pushCursor` is recommended for JSON bodies.
- The client passes it as `Last-Event-ID` on its first listen (field-js: the `lastEventId` option of
  `PushStream`). After a `reset` it reloads its state, taking a new cursor with it.

## 10. Configuration

| key | default | range |
|---|---|---|
| `push.driver` | `postgres` | `postgres`, `redis`, `platform` (amendment 17) |
| `push.redis-instance` | the default Redis instance | a configured instance |
| `push.retention` | 24h | 10m to 24h |
| `push.max-data-bytes` | 16384 | 1 to 65536 |
| `push.max-topics` | 100 | 1 to 1000 |
| `push.relay.batch` / `push.relay.interval` | 500 / 1s | 1–5000 / 50ms–10s |
| `push.relay.lease` | 5s | 1s to 60s |
| `push.stream.buffer` | 256 | 16 to 10 000 |
| `push.stream.max-lifetime` | 1h | 1m to 24h |
| `push.recent` | 10000 | 0 to 1 000 000 |
| `push.max-streams` / `push.max-streams-per-principal` | 50000 / 20 | |
| `push.stream.secret`, `push.ticket.key` | (secrets, required) | `push.stream.secret` is not needed with `platform` (amendment 17) |

## 11. Metrics, health and the load test

**Metrics:**
- `fw_push_published_total`;
- `fw_push_relay_lag_seconds` (a timer: per relay run, the age of the oldest outbox row it moved;
  amended 2026-11-08, section 17);
- `fw_push_log_id` (gauge);
- `fw_push_streams_open`;
- `fw_push_delivered_total`;
- `fw_push_streams_ended_total{reason}`, with `client`, `slow`, `expired`, `revoked`, `drain`;
- `fw_push_resets_total{reason}`;
- `fw_push_replay_source_total{source}`, with `memory` or `log`.

**Health:** `background:push-relay` comes from the loop. Also `push:log`: the log or Redis is
reachable.

**Load test (P1, with the router benchmark rig).** It must reach these before the module is called
done, on one 8 GB Fargate task:
- **Idle connections:** 100 000 idle streams. Record memory per stream, and the open-file limit
  the task needs.
- **Fan-out:** 1 000 pushes/s spread over 10 000 topics. Delay from commit to client: p99 under
  250 ms.
- **Broadcast:** one push to 50 000 streams on one topic. Time until the last stream has it.
- **Restart storm:** restart one of two tasks under load. Record how long until every client has
  resumed with nothing lost, and the database load during it (reads from memory, not the log).

## 12. A4: a platform push gateway (sketch, not in P0 to P4)

The platform's specification of the gateway is `docs/push-gateway-spec.md` of the platform repository
(accepted 2026-11-09); it turns this sketch into a buildable plan, and its section 2.1 lists the
framework changes, built in Go as amendment 16 of section 17 (multi-application hosts, per-application
limits, the `client` member, hosting without the framework HTTP server, batch publishing), and
`push.driver=platform`, the publish sink for framework applications, as amendment 17 (Go; not Java).

The platform will host a push gateway, its own service (like the router), built on this module.
Applications that cannot hold streams themselves use it, Laravel and PHP-FPM in particular. So do
clients that listen to several applications on one stream (a field device), and operations that
want one view. It fits on top of this contract:

- **Publishing:** a third sink. The push is written to the application's outbox as a `PUSH` row,
  in the same transaction (every SDK writes outbox rows, Laravel included). The platform's outbox
  processor hands it to the gateway, whose relay logs it. Application code does not change:
  `andPush` is the same, only `push.driver` differs (`platform`).
- **Topics:** every topic starts with its application code (section 1), so they never collide. The
  gateway accepts pushes for an application only on that application's topics.
- **Rules** are synced to the platform like permissions (they are data, 6.3). The gateway applies
  them to its own authentication: platform users, portal users, field workers.
- **Tickets** are verified with each application's public keys, which the platform holds
  (registered or fetched from `/push/keys`). One subscribe may carry tickets of several
  applications (6.4).
- **Wire:** sections 6 and 7 unchanged; the SDK readers point at the gateway's base URL.
- **Isolation:** per-application limits on publish rate, data size and open streams, plus a pause.
  One application's burst or storm must not slow another's streams.
- **Console:**
  - topics and rules per application;
  - open streams per application and client;
  - relay lag and delay;
  - a recent pushes view per topic, gated like ingestion traces;
  - retention, a test send and the pause.
- **Scale:** gateway tasks at 25k to 50k streams each behind the ALB; Redis (A2) between them past a
  few tasks.

## 13. Conformance vectors

In `conformance/push/`, shared by Go and Java (and later Rust and the gateway):

- `topics.json`: valid and invalid topics, types and data sizes, and rule patterns with
  `(context, topic) → allowed | denied`.
- `tickets.json`: a fixed Ed25519 key pair, tickets (valid, expired, wrong `aud`, `kid`, `iss`,
  topic outside `iss`, `cnf` mismatch) and the granted and denied topics for each.
- `wire.json`: the exact bytes of a push event, `subscribed`, `reset` and `auth-expired`.
- `replay.json`: a log (ids, topics, clients) plus a subscription and a `Last-Event-ID`. Expected:
  the ids sent, or a `reset` with its reason, covering the client rule of section 5.
- `spelling.json` (2026-11-19, written by Java): tickets and stream tokens as issued and re-spelled
  every way, with the answer each gets; `issued-before.json`: tickets and stream tokens the Go and
  Java code issued before the spelling rule, which must still verify ([token
  spelling](token-spelling.md)).

## 14. Tests (contract test suite, each driver)

- Pushes from a rolled-back transaction are never sent.
- Pushes from concurrent transactions committing out of id order arrive in log order with no gap
  and no reorder.
- Two hosts on one database: a push published on one reaches streams on the other.
- A relay killed mid-run: its replacement neither loses nor repeats a push. A2's crash between
  `XADD` and delete is deduplicated.
- Resume after a drop; a reset for an id older than retention and for an unknown id; expiry with
  `auth-expired`; a slow stream ended and resumed losslessly.
- The client filter of section 5, including the platform client.
- Each rule and ticket case of the vectors.
- Drain ends streams and refuses subscribes.

## 15. Not in this contract

- Client-to-server messages (WebSocket).
- Presence ("who is listening").
- Mobile push notifications.
- Ordering across hosts.
- Exactly-once beyond what the ids give: a client that resumes from an older id gets those pushes
  again, and drops ids it has already applied.

## 16. Owner rulings (2026-11-08)

1. **Tickets are EdDSA from the start**, so the A4 gateway verifies them without the application's secret.
2. **One subscribe mode:** subscribe, then listen. No direct `GET /push/stream?topic=...` with header
   authentication.
3. **Retention is configurable, 24 h at most** (`push.retention`, 10 minutes to 24 hours). One value
   per host; no per-topic retention.
4. **The first consumer (P4) is field workers' job updates**: a worker's device listens to its own
   topic (`{application}:field-worker:{principal}:jobs`, rule `{principal}`, principal kind
   `FIELD_WORKER`) through field-js, subscribing with its field token and DPoP.

## 17. Amendments from the Go build (P1a, 2026-11-08)

Smallest calls made where the text was silent or could not be built as written:

1. **Publishing (section 2).** Go `usecase.Push(topic, type, data)` is a plan step (passed to
   `NewPlan` like `Insert` or `Append`); a failure writing it is `INTERNAL` with step code `PUSH`. A
   plan whose only steps are pushes is valid (it is not "appends only"). The runner learns
   `push.max-data-bytes` from `usecase.WithPushMaxDataBytes` (`pushes.RunnerOption()`; default 16384).
   `fw_push_published_total` is counted by the relay as it logs (committed pushes only).
2. **The relay (section 3)** holds its lock (lease `push.relay.lease`, default 5 s, refreshed every
   third of it; 15 s fixed until amendment 11) for as long as it runs: one gated
   run listens on `fw_push_outbox` and drains the outbox until shutdown or the lock is lost; another
   instance retries every `push.relay.interval`. It takes rows with `SELECT ... ORDER BY id LIMIT n
   FOR UPDATE`, always from the head of the queue, never after a remembered id.
3. **Retention (section 4)** never removes the newest log entry. (When this was written A1's id was
   `max(id) + 1`, which would otherwise have started again at 1; since amendment 18 the ids come from
   a counter row that never falls, and the rule stays as what every driver does.) **"Older than the
   oldest id kept" (section 7)** means: the log may have removed a push after the client's
   `Last-Event-ID`. A driver reports the highest id removed (`Trimmed`; A1: the higher of its
   retention edge and the oldest id the table holds minus one, its ids having no gaps, or the last
   id when the table holds no row, amendment 18; A2: the stream's `max-deleted-entry-id`), and the
   reset is sent when `Last-Event-ID` is below it. A `Last-Event-ID` equal to the oldest id kept minus one
   loses nothing and is not reset. Replaying from the log checks this after each page it reads; a
   replay from memory (everything after `Last-Event-ID` still held) is never a reset.
4. **Subscribe (6.1).** `topics` must hold 1 to `push.max-topics` entries (counted as sent);
   duplicates are dropped; `denied` is always present (an empty list). Without credentials the
   stream's client is the first valid ticket's; a request with neither credentials nor a valid ticket
   is `401`. A ticket whose `client` is not the stream's client grants nothing (`TICKET_INVALID`).
   The limits of section 8 are also checked when the stream opens (`429 PUSH_LIMIT` on the `GET`),
   because a stream token can be used more than once. A host that is draining answers `503
   UNAVAILABLE`.
5. **Rules (6.3).** A pattern's first segment is a literal and must be the application's code (a
   start-up problem otherwise); a placeholder name is `[a-z][A-Za-z0-9]*`. `{client}` alone does not
   make a rule safe: it needs `{principal}` or `requires`. A public rule allows a request without
   credentials.
6. **Tickets (6.4).** `push.ticket.key` is `<kid>:<base64url of a 32-byte Ed25519 seed>`, comma
   separated, the signing key first and the previous one second (at most two); `GET /push/keys` lists
   both. A minted ticket's `exp` is `iat` + 2 minutes. Also invalid: a header with `crit`, an `iat`
   more than a minute ahead of the host's clock, a `stream-exp` already past. "A DPoP proof with that
   key" (`cnf`) means the subscribe request is authenticated with a field token bound to that key
   (sessions contract section 15); there is no proof without a token. A ticket that names a requested
   topic but grants nothing makes its denial `TICKET_INVALID`; a malformed ticket (not a JWS compact
   with JSON header and claims) is `400`.
7. **Revocation (section 7).** Go `pushes.EndStreams(ctx, Holder{Principal, Device, Session})` ends
   the matching streams on every instance (A1: `pg_notify('fw_push_end', <holder>)`, which every hub
   follows; a hub serves streams only once it follows the log, so no such signal is missed), with
   `auth-expired`. `flowcatalyst.PushHolder(event)` turns a field revocation event into the holder;
   the application calls both from its `OnFieldRevocation` handler. A sign-out hook is not built yet.
8. **Configuration (section 10).** `push.stream.secret` has at least 32 characters;
   `push.max-streams` and `push.max-streams-per-principal` are at least 1.
9. **Metrics (section 11).** `fw_push_relay_lag_seconds` is a timer: the framework's registry
   refuses a gauge named `_seconds`. `push:log` is an informational health check (the database's
   own check is the critical one).
10. **A2 retention uses `XDEL`** (Go build, 2026-11-08). Redis moves a stream's `max-deleted-entry-id`
   on `XDEL` only, not on `XTRIM` or `XADD ... MINID` (checked on Redis 8.x), and `Trimmed` (amendment
   3) is that field. So `Prune` reads the entries below the edge and deletes them with `XDEL` in batches,
   never the newest. The edge is a Redis entry id, that is the Redis server's clock; the application's
   clock should agree with it to within seconds. `Latest` is `last-generated-id` and `Trimmed` is
   `max-deleted-entry-id`; ids are `ms * 2^20 + seq`, not contiguous. A1's and A2's `Log` interface is
   the same. The channel for `End` is `fw:push:end` (`PUBLISH`/`SUBSCRIBE`); both keys take an optional
   prefix.
11. **After the first load test** (Go, 2026-11-08; [results](../push-load-test-results.md), section
   "After the fixes"). Four findings fixed:
   - **Relay failover (sections 3 and 10).** The lease is `push.relay.lease`, default 5 s (1 s to
     60 s), refreshed every third of it; a cleanly stopping relay releases the lock (it did, once its
     run returned; a run is now let finish instead of being cancelled, see the drain). After a
     `kill -9` the pushes committed meanwhile arrived up to 12 to 31 s late; now about 5 s. A shorter
     lease is also lost sooner when the database stalls (the relay then takes the lock again).
   - **Memory after a restart (section 8).** The hub reads the newest `push.recent + 1` entries in
     one read before it serves (`Log.Newest`, a method added to the driver interface: A1 `ORDER BY id
     DESC LIMIT`, A2 `XREVRANGE`). It then holds every push after the oldest of them; when the log
     holds no more than `push.recent`, every push after the log's `Trimmed` (read after the entries,
     so a push pruned meanwhile is not counted as held, and a client below `Trimmed` still gets its
     reset from the log). A replay from the log holds one page (1000 entries) and the last 10 000
     outbox ids (an A2 duplicate is logged again within one relay batch, at most 5000), never the
     whole replay; streams resuming from the same id at the same time share each page read.
     Overlapping reads from different ids are not merged: with the memory warmed they are the
     clients away for longer than `push.recent` pushes, and a topic filter in the read would serve
     them better than merging.
   - **The drain (section 8).** When the server's drain begins, the hub ends every open stream in
     one pass (reason `drain`), opens no more (`503 UNAVAILABLE`) and stops reading the log (no
     stream is left to hear it). The slow shutdown was not the streams: shutdown cancelled the hub's
     read of the log (and could cancel a relay run) half-way, and pgx then abandons the connection
     after a cancel request to PostgreSQL that it waits up to 15 s to be acknowledged; closing the
     pool waited for it (`shutdown action overran` on `db`). A log read or relay run under way at
     shutdown, or when the lock is lost, is now let finish, bounded by 10 s; a relay run that
     overlaps the next relay's is safe (section 3: `FOR UPDATE`; A1's lock on the counter row, which
     was its primary key until amendment 18; A2's outbox ids).
     On the test Mac, closing tens of thousands of loopback connections at once also stalls the
     kernel for seconds; that is the machine's, not the module's.
   - **Memory per stream (section 8).** The stream buffer holds pointers to the pushes, each encoded
     once as its SSE event and shared by every stream; it grows only as far as the stream falls
     behind (an idle stream holds none). `push.stream.buffer` still counts pushes and a full buffer
     still ends the stream. A stream keeps two goroutines (the handler and net/http's read of the
     connection, which notices a client that left at once); one would need a hijacked connection
     that notices a closed client only at its next write.
12. **Snapshot cursor (section 9.1, 2026-11-09).** Go `pushes.Cursor()` returns the hub's highest
    dispatched id as a decimal string ("0" for an empty log), with no context and no error. It is
    read before the state; a lagging cursor is safe. `Last-Event-ID: 0` works as any other id: it
    replays everything after 0, or resets with `retention` if the log has trimmed past it.
13. **Invalid `Last-Event-ID` (section 7, 2026-11-09).** A `Last-Event-ID` (header or `lastEventId`
    query) that is present but not a non-negative integer (`12-34`, `abc`, `-1`) is answered with
    `reset` (reason `unknown-id`, id `latest`) after `subscribed`, then the stream continues live.
    Before, it was treated as absent and the client silently missed changes. An empty or blank value
    is still no cursor. `conformance/push/replay.json` has the case.

14. **The Java build (P2a, 2026-11-09).** `framework-push` implements sections 1 to 11 and the amendments
    above; a Java host and a Go host on one database share the tables `fw_push_outbox` and
    `fw_push_log`, the channels `fw_push_outbox`, `fw_push_log` and `fw_push_end` (the same payloads),
    the relay lock `svc:push-relay` and the migration history key `push`. (Both must be of a version
    with amendment 18 or both without: a module without `V0002` refuses to start on a database
    where it was applied.) Stream tokens are valid on
    the hosts that share `push.stream.secret` only, as before. What the Java build settled:
    - **Layout.** One module, `framework-push`, holds the core and the A1 driver: the outbox is always
      on the default database and the relay is database-bound, so there is no database-free core to
      split off as `framework-locks` / `framework-locks-database` are. The `Log` interface is public,
      so a Redis driver can be its own module (`framework-push-redis`, like `framework-locks-redis`);
      `PushModule.Builder.redis(provider)` plugs the Redis one in, and `push.driver` `redis` without it
      is a start-up problem (amendment 15 replaced the first form of this, `Builder.log`). The value `Push` and the writing of the outbox row (`PushOutbox`) are in
      `framework-usecase`, which the runner needs and which `framework-push` depends on, as Go's
      `internal/pushrow` is shared by `usecase` and `push`.
    - **Publishing (section 2).** `plan.andPush(push)` adds a push after the steps added so far (and
      after the appends of the last of them), written by the runner in the attempt's transaction
      (step code `PUSH`); a plan always has an event step, so the Go case "a plan of pushes only" does
      not arise. `Push.of(topic, type, data)` (a map, a record or a Jackson tree; map keys sorted) and
      `Push.ofJson(...)` refuse a bad topic, type or data with an `InvalidPushException` (an
      `IllegalArgumentException` with the reason code of `topics.json`); thrown while a use case is
      decided it fails the run as `INTERNAL` / `INVALID_PUSH` (not `EXECUTE`), logged as a bug, as does
      a push over `push.max-data-bytes`. The module tells the runner the limit when it boots
      (`UseCases.pushMaxDataBytes`; default 16384). `Pushes.publish(tx, context, push)` takes the
      framework's `Tx`; over the limit it throws `InvalidPushException` `DATA_TOO_LARGE`.
    - **Relay (section 3, amendments 2 and 11).** The loop `push-relay` is gated by the lock
      `svc:push-relay` with the lease `push.relay.lease`; its task holds the lock for as long as it
      runs, listening on `fw_push_outbox` (a connection of its own) and polling every
      `push.relay.interval`. The lock's loss interrupts the loop's thread; a run is made on a thread
      of its own that nothing interrupts and is waited for up to 10 s, so a stop or a lost lock never
      leaves a run half-way.
    - **The hub.** Streams run on the HTTP server's virtual threads, one each, parked on a queue; the
      hub keeps two virtual threads (the reader of the log and the driver's follower, whose pooled
      connection it holds for as long as it runs). It warms its memory when the application boots,
      before the server is started, and the application's start waits up to 10 s for the follower.
      The server's drain reaches the hub through `HttpServer.beforeDrain`, so every stream ends at
      once. **Difference from Go:** a client that went away is noticed at the stream's next write,
      at the latest at the heartbeat (`http.sse.heartbeat`, 25 s by default, which the push stream
      uses), not at once; its slot under the limits of section 8 is freed then.
    - **Authentication (6.1).** `PushAuth.authModule()` authenticates a subscribe through the auth
      module as Go's `AuthModule` does. The build added `AuthContextResolver.carriesCredentials` and
      `AuthContextResolver.authenticated` and `FieldPrincipal.keyThumbprint` (the token's
      `cnf.jkt`), the parallels of Go's `Module.CarriesCredentials`, `auth.Current` and
      `FieldPrincipal.KeyThumbprint`.
    - **Revocation (amendment 7).** `PushHolders.of(FieldRevocation)` in `framework-flowcatalyst` is
      Go's `flowcatalyst.PushHolder` (the module depends on `framework-push` optionally);
      `Pushes.endStreams(Holder)` is `EndStreams`.
    - **Configuration (section 10).** The ranges are checked when the module is built and reported
      together as a start-up failure; topic rules are declared on the module's builder (`topic`,
      `publicTopic`), and an open rule is a start-up problem as in Go.
15. **The Java Redis driver (A2, 2026-11-09).** `framework-push-redis` (`RedisPushLog`, `RedisPushLogs`)
    is the Go `RedisStreamLog` on Jedis: the same keys (`<prefix>fw:push`, `<prefix>fw:push:end`), the
    same fields in the same order, the same payload on the end channel, the same id mapping
    (`ms * 2^20 + seq`, a sequence of 2^20 or more is an error), `Append` as one `MULTI`/`EXEC` of
    `XADD`, `ReadAfter` by exclusive `XRANGE`, `Newest` by `XREVRANGE`, `Latest` the stream's
    `last-generated-id`, `Trimmed` its `max-deleted-entry-id`, `Prune` by `XDEL` in batches of 1000
    that never deletes the newest and sends nothing for an edge at or before the epoch, and `Follow`
    by `XREAD BLOCK` (one second) plus a subscription to the end channel. The contract tests of
    section 14 and the wire and replay vectors run on both drivers. What differs from Go, and why:
    - **Selection.** Go's `RedisClients(clients, prefix)` option becomes
      `PushModule.Builder.redis(RedisPushLogs.redis(prefix))`: the provider reads `push.redis-instance`
      (the default Redis instance when unset) from the framework's `RedisConnections`, so `RedisModule`
      is listed too. `push.driver=redis` without the builder call is a start-up problem naming it;
      with `push.driver=postgres` the call is ignored, as in Go. `Builder.log(provider)` stays for a
      driver of your own and wins over both settings. This is amendment 14's "layout" rule, refined:
      `framework-push` cannot depend on the driver module (no scanning, no reflection for wiring).
    - **Failure.** `Follow` throws `LogException` where Go returns an error; `LogException` gained a
      constructor with a message only (a stored entry that cannot be read has no cause).
    - **Connections.** Jedis has no cancellable blocked read, so the subscription runs on a virtual
      thread of its own and `follow` unsubscribes and joins it when it returns; a follower holds two
      pooled connections (the subscription and the `XREAD`).
    - **Tests.** The Java contract suites take a `LogBackend`; `framework-push` publishes its test
      classes (a `test-jar`) and `framework-push-redis` extends them. The replay vector's host starts
      its clock at the epoch for every driver, because A2's vector ids are milliseconds near 0 and a
      retention edge of "clock less retention" would otherwise prune them while the test loads the log
      (the same race Go fixed).
16. **Multi-application hosts (A4, Go, 2026-11-09).** The framework side of the platform gateway
    (`docs/push-gateway-spec.md` of the platform repository, sections 2.1, 4, 9 and 10), in Go only for
    now (the gateway is Go; the Java module has none of it). A host that serves one application
    behaves exactly as before: every item below is opt-in, and the error bodies and codes of the
    existing limits and denials are unchanged.
    - **Many applications in one host (6.3, 6.4, 1).** `push.MultiApplication(rules, keys, opts...)`
      is a `Build` option. `rules` is a `RuleProvider` (`Rules(application) []Rule`), `keys` a
      `TicketKeyResolver` (`PublicKey(issuer, kid) (ed25519.PublicKey, bool)`). Both are read for every
      subscribe and listen, so the host may change what they answer at any time (the gateway reloads on
      sync); the module caches nothing. A topic is granted by a rule of its own application only: the
      application is the topic's first segment, and the rules are `rules.Rules(application)`, those
      of another application's pattern ignored. A ticket is verified with the key the resolver gives
      for its `iss` and `kid` (an `iss` that is not an application code, an unknown issuer or kid
      grants nothing), and grants topics of its issuer's application only (a ticket of `alpha` naming
      a `beta` topic grants nothing: `topic-outside-iss`). Tickets of several issuers compose in one
      subscribe. A ticket naming another client than the stream's grants nothing, as 17.4 says: the
      stream's client is the credentials' or, without credentials, that of the first valid ticket (or
      the client the body names, below), whatever the issuers. *Amended 2026-12-18:* a host whose
      pushes name a client by another value than the services' tickets do (the Logres gateway logs
      a push under the platform's client id, a service names its client by identifier) gives
      `TicketClientsFrom(r)`, a `TicketClientResolver` (`ResolveClient(ctx, application, client)`):
      each valid ticket's client, other than the platform client's value, is resolved once per
      application and client in a subscribe, before any comparison, and so is the body's `client` when
      it is compared with a ticket's (without credentials). A client the resolver does not know (or
      that the host's own rule refuses) makes that ticket invalid (`ErrUnknownClient`, reason
      `client-unknown`); any other error is the subscribe's answer. Without it a ticket's client is
      taken as it is. The Logres gateway takes a claim shaped as a platform client id as it is and
      looks any other up as an identifier; it checks no access, since the issuer's own key already
      chose the client. An application the providers do not know has its topics denied `TOPIC_FORBIDDEN` (or `TICKET_INVALID` when a ticket that fails
      names the topic), never an error for the whole subscribe. In this mode the rules declared on
      `Declared` (`Topic`, `PublicTopic`) are a start-up problem: the providers are the only source.
      `push.ticket.key` is used only to mint tickets (`Ticket` mints for the host's `Application`) and
      to serve `GET {base}/push/keys`; `DeclareWith(app, OptionalTicketKey())` makes it optional for a
      host that mints nothing, and the endpoint then answers `{"keys":[]}` and `Ticket` fails. A
      single-application host still needs the key, and `Build` reports its absence.
    - **Limits per application (8).** `AppLimits{MaxStreams, MaxDataBytes}` come from an
      `AppLimitProvider` (`AppLimitsFrom(p)`, read for every subscribe, listen and publish, so the
      gateway's console edits apply at once), with a default (`DefaultAppLimits(l)`; initially
      `DefaultAppMaxStreams` = 20 000 streams and push.max-data-bytes); a field that is zero or less
      takes the default. The hub counts the open streams of each application on the instance; a stream
      whose granted topics span several applications counts against each of them. A subscribe or a
      listen that would take an application over its `MaxStreams` is `429 PUSH_LIMIT`, checked with
      the existing limits (after them), with the scope and the application in the envelope's
      `details`: `{"error":"PUSH_LIMIT","message":"...","details":{"scope":"application","application":"beta"}}`.
      The existing limits keep their body without `details`. `MaxDataBytes` replaces
      push.max-data-bytes for the topics of the application (at most 65536) when a push is
      published: `Publish`, `PublishAlone` and `PublishBatch` accept a push for any application in
      this mode and refuse data over its application's limit with `DATA_TOO_LARGE`. Left to the
      gateway: publish rate and the pause (it limits at ingest, before it writes), refusing pushes for
      an application it does not know, and the `usecase.Push` runner, whose limit stays the host's
      push.max-data-bytes.
    - **The `client` member (6.1).** The subscribe body takes an optional `client`
      (`[A-Za-z0-9._-]{1,100}`, else `400 VALIDATION`): `{"topics":[...],"tickets":[...],"client":"..."}`.
      An authenticator that can act for several clients implements `ClientAuthenticator`
      (`AuthenticateClient(r, client)`, `client` being "" when the body names none), which the
      module calls instead of `Authenticate`; it answers `400 VALIDATION` for a credential with
      several clients and none named, and `403 CLIENT_FORBIDDEN` for one that cannot use the client
      named. The module checks once more, for every authenticator, that a client named equals the
      Context's client, else `403 CLIENT_FORBIDDEN`; an `Authenticator` that is not a
      `ClientAuthenticator` (`AuthModule`) behaves as before when `client` is absent. Without
      credentials the stream's client is the first valid ticket's that names the client given; if
      none does, `401`. A platform-wide stream is a `client` of the platform client's value
      (`_platform`) that the authenticator permits.
    - **Hosting without the framework server.** `Pushes.Handler(opts ...httpfw.Option)` serves the
      three routes under `BasePath` as an `http.Handler` (mount it without stripping the prefix),
      through the framework's dispatcher: the error envelope, the correlation id, the body limit and
      an access log that never records the query (so the stream token is not logged). `httpfw.WithDrain`
      (new, public) gives a dispatcher the drain signal that `httpfw.Draining` returns.
      `Pushes.Drain()` begins the module's drain for a host without an httpfw server: the hub ends
      every stream at once (reason `drain`) and a subscribe or listen is `503 UNAVAILABLE` (8, 17.11).
      It is idempotent, and the module also calls it when the application shuts down.
      `DeclareWith(app, ExternalMigrations())` leaves the module's migration set out: the host
      creates `fw_push_outbox`, `fw_push_log` and (since amendment 18) `fw_push_log_head` itself,
      byte for byte as the files of `go/push/migrations` in their order (`V0001`, then `V0002`), and
      keeps them identical to those when the module changes. With the `postgres` driver it also
      registers `push.LogTable()` with its partition manager and gives `push.LogPartitions(parts)`.
    - **Batch publishing (2).** `Pushes.PublishBatch(ctx, tx, items ...Publication)` and
      `PublishBatchAlone(ctx, items...)` write pushes, each a `Publication{Context, Push}` with its
      own client, with one statement in the caller's transaction (or one of its own): all of the rows
      and the one notification exist when it commits, or none. Every item is checked before anything
      is written (a zero Context or Push, data over its limit), and the error names the item's
      position. The rows get outbox ids in the order given, so the log keeps it.
    - **Release.** The core module `github.com/flowcatalyst/framework/go` is versioned by the tag
      `go/vX.Y.Z` (`make -C go release-go BUMP=0.1.0` for the first); the platform imports it from the
      first such tag.
17. **`push.driver=platform` (A4, Go, 2026-11-09).** The publish sink for an application that uses
    the platform's push gateway (`docs/push-gateway-spec.md` of the platform repository, sections 2.1
    item 4, 6.1, 6.4 and 8) instead of hosting push itself. Application code does not change
    (`usecase.Push`, `Pushes.Publish`); the application moves between the two by configuration.
    - **Setting.** `push.driver` accepts `platform` next to `postgres` and `redis`. With it the module
      keeps no log, hub, relay or retention loop and no `push:log` health check, serves **no routes**
      (`Routes()` is empty, `Handler()` answers 404, `Drain()` does nothing), and needs no
      `push.stream.secret` (a value that is set is ignored, so a deployment can switch by changing one
      key; `Authenticate` and `RedisLog` options are ignored with a warning, `BasePath` has no effect).
      `push.ticket.key` is **required** (tickets are still minted here and verified by the gateway),
      the lock instances are not used, the default database instance is. `platform` with
      `MultiApplication` is a start-up problem (a gateway does not publish through another).
    - **The row.** `usecase.Push` (any use case), `Pushes.Publish`, `PublishAlone`, `PublishBatch` and
      `PublishBatchAlone` write one `PUSH` row per push to the application's `outbox_messages`, in the
      caller's transaction (the run's transaction for `usecase.Push`, in plan order; the caller's `tx`
      for `Publish` and `PublishBatch`; its own for the `...Alone` forms), with the columns of the
      shared `insert.sql` and the statement `WITH woken AS (SELECT pg_notify('fc_outbox_push', ''))
      INSERT ... SELECT ... FROM woken`, so the platform's outbox processor wakes when the transaction
      commits and not before. Row: `id` a TSID (or the push's own id), `type` `PUSH`, `message_group`
      the **topic** by default, `status` 0, `client_id` the Context's client, `payload_size` the
      payload's bytes, `headers` null. Payload, compact, members in this order: `topic`, `type`,
      `data` (the JSON object itself), `clientCode` (the Context's client, absent for the platform
      client, like a dispatch job), `pushId` (= the row id). It is the vector
      `conformance/outbox/outbox-push.json`, which the Go outbox conformance test writes and compares
      byte for byte, with its `invalidPushes` (the codes of section 1, and `PUSH_ID_INVALID`,
      `CLIENT_INVALID`).
    - **Options.** `usecase.Push(topic, type, data, opts...)` takes `PushUngrouped()` (no message
      group: the processor sends such rows concurrently, no order), `PushMessageGroup(g)`,
      `PushID(id)` (the row id and `pushId`, `[0-9A-Za-z_-]{1,26}`) and `PushClientCode(code)` (a
      client other than the Context's, by identifier). The first two are ordering hints the hosted
      drivers ignore (they log in commit order). `PushID` and `PushClientCode` exist only in this row:
      with a hosted driver a push that carries them fails the run as `INTERNAL` / `INVALID_PUSH`
      (reason `OPTION_UNSUPPORTED`) rather than lose them silently. The runner learns the driver from
      `Pushes.RunnerOption()` (`usecase.WithPlatformPushes`); `usecase.NewRunner(b, outbox, db,
      pushes.RunnerOption())` is unchanged. The data limit is `push.max-data-bytes`, as before.
    - **Ordering.** The guarantee "log order = commit order" is the gateway's (spec 6.5): the pushes
      of one message group (default one topic) of this application arrive in outbox order.
    - **Sync.** The `flowcatalyst` module (`flowcatalyst.WithPushes(pushes)`) sends the gateway the
      rules declared on `push.Declared` and the JWKS of `push.ticket.key` with
      `POST /api/applications/{app}/push/sync`, body `{"rules": [{"pattern", "requires", "public"}],
      "keys": <JWKS>}` (`Pushes.GatewaySync()`), a declarative full replace, as a category `PUSH` after
      the definitions: by the `sync` command (with `--dry-run` it lists the patterns and sends
      nothing) and, when `flowcatalyst.sync.on-boot` is set, at start-up (a failure is logged, never
      fatal). Without `WithPushes`, or with another driver, the module does nothing for push. With the
      module disabled the rules are not synced (warned at start). The private seeds never leave the
      application.
    - **No local cursor.** The gateway owns the log, so `Pushes.Cursor()` returns `""` (and
      `HasCursor()` is false) instead of a number that means nothing to the gateway. A snapshot
      endpoint that returns `""` gives the client nothing to send as `Last-Event-ID`; its first listen
      is then live, and the client closes the gap between its state read and the listen by reading the
      state once more when its stream reports `subscribed` (section 9.1's reasoning, applied by the
      client). A cursor read from the gateway is a platform API that does not exist yet.
    - **Streams.** `Pushes.EndStreams` and `EndPrincipal` return `ErrPlatformDriver`: the gateway ends
      the streams of a platform sign-out and of a revoked field login itself (spec section 5). An
      application's own ticket-only sessions cannot be ended from here yet.
    - **Moving between hosting and the gateway.** The clients' `baseUrl` changes and they reload once;
      their last ids mean nothing on the other host (`reset` with `unknown-id`, spec 6.4).
    - **Java** has none of this (`framework-push`, `Plan.andPush`, the `flowcatalyst` sync): it would
      need the same `platform` driver value, a `PUSH` row writer in `framework-usecase` for
      `Plan.andPush` and `Pushes.publish`, `Pushes` without hub or routes, and the push category in
      the `flowcatalyst` module's sync.
18. **The A1 log is a partitioned table (2026-12-03, owner ruling; built in Go and in Java).** `fw_push_log` only grows: every push is a row, kept for `push.retention`, and until now a
    loop deleted the old rows every minute. The repository's rule is that such a table is
    range-partitioned and registered with the partition manager, which drops whole partitions
    (partitions contract). Two things stood in the way. The id was `max(id) + 1` and `PRIMARY KEY
    (id)` refused a second relay, but PostgreSQL requires the partition column in every unique key,
    and `(id, logged_at)` does not guard the id. And retention kept the newest row so that
    `max(id) + 1` never started again at 1, but dropping partitions can empty the table. The answer
    to both is a counter row. Nothing a client or an application sees changes: the ids, the wire
    format, the channels `fw_push_outbox`, `fw_push_log` and `fw_push_end`, the `Log` interface, the
    metrics, `push.retention`, the loops `push-relay` and `push-retention`, and the A2 driver are as
    they were.
    - **The tables.** `fw_push_log_head` holds exactly one row (`one` is its key, always true):
      `last_id`, the highest id ever logged, and `trimmed_id`, the highest id retention has removed.
      `fw_push_log` keeps its columns, is `PARTITION BY RANGE (logged_at)` with `PRIMARY KEY (id,
      logged_at)` and no other index, and carries `CHECK (id > N)` (the migration, below). The DDL
      is in section 4. The driver never creates the head row; the migration does. Without it append,
      latest, trimmed and prune fail, `ReadAfter` reads as if the edge were 0 (`GREATEST` ignores
      NULL) and `Newest` returns nothing.
    - **Append** (the relay, inside its transaction, a batch of `n` rows in outbox id order, stamped
      with one instant `at`, the application's clock read after the outbox rows were taken). Three statements:

      ```sql
      UPDATE fw_push_log_head
      SET last_id = GREATEST(last_id, (SELECT coalesce(max(id), 0) FROM fw_push_log)) + $1   -- $1 = n
      RETURNING last_id;
      -- the batch's ids are last_id - n + 1 .. last_id, in the rows' order
      INSERT INTO fw_push_log (id, topic, type, client, data, logged_at) ...;   -- client NULL for the platform client, logged_at = at for every row
      SELECT pg_notify('fw_push_log', '<last_id>');
      ```

      The `UPDATE` locks the head row until the relay's transaction ends. A second relay waits
      there and, when the first commits, continues from the first one's `last_id` (in READ
      COMMITTED the waiting `UPDATE` is evaluated again on the committed row), so ids are unique,
      have no gap and follow commit order. A relay that rolls back gives its ids back with the rest
      of its transaction. `last_id` never falls, so ids never start again, also when the table is
      empty. `GREATEST(last_id, max(id))` keeps the counter from falling behind the table: during a
      rolling deploy a relay of the previous version still writes `max(id) + 1` without the counter.
    - **Latest** is the counter, which stays when its row is gone:
      `SELECT last_id FROM fw_push_log_head`.
    - **Trimmed** is the higher of the retention edge and the id below the oldest row the table
      still holds (the ids have no gaps, so everything below that row went with a partition); with
      no row at all, everything up to `last_id` is gone:

      ```sql
      SELECT GREATEST(trimmed_id, coalesce((SELECT min(id) FROM fw_push_log) - 1, last_id))
      FROM fw_push_log_head;
      ```
    - **ReadAfter(after, limit)** and **Newest(limit)** never return a row at or below the retention
      edge: a row retention has removed is invisible, exactly as a deleted row was.

      ```sql
      SELECT id, topic, type, coalesce(client, ''), data, logged_at FROM fw_push_log
      WHERE id > GREATEST($1::bigint, (SELECT trimmed_id FROM fw_push_log_head)) ORDER BY id LIMIT $2;

      SELECT id, topic, type, client, data, logged_at FROM (
        SELECT id, topic, type, coalesce(client, '') AS client, data, logged_at FROM fw_push_log
        WHERE id > (SELECT trimmed_id FROM fw_push_log_head) ORDER BY id DESC LIMIT $1
      ) newest ORDER BY id;
      ```

      Both are ordered scans of each partition's primary-key index, merged (checked with `EXPLAIN`
      on PostgreSQL 18 with three million rows: no sort for `ReadAfter`, no scan of a whole
      partition, no other index needed); at most about six partitions exist.
    - **Prune(before)** deletes nothing. It moves `trimmed_id`, never back and never to the newest
      row, and returns how far it moved. The ids have no gaps, so that is the number of pushes
      removed. What it removes, in words:
      1. every row logged before the UTC day `before` falls in (`logged_at <
         date_trunc('day', before, 'UTC')`), whatever its id. Those are the rows of the partitions
         that ended at or before `before`, and only such a partition can be dropped (a partition
         is dropped 24 hours after its day ended, and `before` is at most 24 hours back), so
         whatever a drop takes has been removed already;
      2. within the day `before` falls in, the rows above the edge in id order, up to but not
         including the first one logged at or after `before`. When that first row is the newest,
         or no such row exists, the run ends below the newest row;
      3. never the newest row (amendment 3): the edge is at most the newest id less one.

      One statement:

      ```sql
      WITH head AS (SELECT trimmed_id FROM fw_push_log_head FOR UPDATE),
           newest AS (SELECT coalesce(max(id), 0) AS id FROM fw_push_log)
      UPDATE fw_push_log_head h
      SET trimmed_id = GREATEST(head.trimmed_id, LEAST(newest.id - 1, GREATEST(
          coalesce((SELECT max(l.id) FROM fw_push_log l
                    WHERE l.logged_at < date_trunc('day', $1::timestamptz, 'UTC')), 0),
          coalesce((SELECT min(l.id) FROM fw_push_log l
                    WHERE l.id > head.trimmed_id AND l.logged_at >= $1), newest.id) - 1)))
      FROM head, newest
      RETURNING h.trimmed_id - head.trimmed_id;
      ```

      **Stamps out of id order.** `logged_at` is the clock of the relay's instance, so two relay
      instances whose clocks differ can stamp a higher id earlier than a lower one. With stamps in
      id order the rule is "everything logged before `before`, but the newest". Out of order, inside
      the day `before` falls in, a row that is not old yet stops the run of rule 2: the older rows
      above it stay readable until it has aged, which is the safe side (a push is kept a little
      longer than `push.retention`, by no more than the clocks differ). Across midnight rule 1
      wins: a young row whose id is below a row of an earlier day is removed with that day, early,
      and its reader gets a reset, never a silent gap.

      **Why the newest row is the snapshot's.** Every instance runs the loop `push-retention` (each
      minute, `before` = the clock less `push.retention`), so prunes overlap each other and the
      relay. `FOR UPDATE` makes each wait for the head row and read `trimmed_id` as committed,
      which is what makes the returned numbers add up to the pushes removed: without it, prunes
      that started together each report the whole move. The subqueries over `fw_push_log` still
      read the statement's snapshot, taken before the wait. So "the newest row" is `max(id)` of
      that snapshot and not the head row's `last_id`, although the row is locked: `last_id` may count rows a relay committed
      during the wait, the snapshot does not hold them, and an edge bounded by `last_id - 1` would
      pass rows the statement never looked at. A prune that overlapped a relay can therefore stop
      one row short; the next one, a minute later, takes it.

      **Cost.** An index probe in each partition and the index entries of the rows that became old
      since the last prune: measured on PostgreSQL 18 with three million rows, two million of them
      in the day before the edge's, 0.06 ms and 38 buffers.
    - **Partitions.** The table is declared to the partition manager as: partitioned on the
      `timestamptz` column `logged_at`, by day (UTC days, partitions `fw_push_log_pYYYYMMDD`), three
      days created ahead, a partition dropped once its whole day ended at least 24 hours ago, on the
      default database instance. Go: `push.LogTable()` returns that `partitions.Table` (`By:
      partitions.ByColumn("logged_at")`, `Interval: partitions.Day`, `Ahead: 3`, `Retention:
      partitions.DropAfter(24 * time.Hour)`); it takes no parameter. Retention is therefore logical
      first and physical second: a row is invisible once it is older than `push.retention` (the
      edge, at most 24 h, moved each minute), which keeps the owner's ruling "24 h at most" and the
      behaviour of the other driver, and it exists for between 24 and 48 hours after it was logged
      (longer by the wait between the partition manager's passes). The partition manager creates
      the partitions at start-up, before the first append, with the application's clock, the same
      clock the relay stamps `logged_at` with; its health check `partitions:fw_push_log` (critical)
      is down when tomorrow's partition is missing. An append whose instant has no partition fails
      (SQLSTATE `23514`), the relay's run rolls back and the pushes wait in `fw_push_outbox`.
      When every partition that held a row has been dropped (no push for two days), the table is
      empty: `Latest` is still `last_id`, `Trimmed` is `last_id`, and the next push gets
      `last_id + 1`.
    - **Start-up.** When `push.driver` is `postgres`, the module is given the built partition
      manager (Go: the build option `push.LogPartitions(parts)`, `parts` being what
      `partitions.Build` returned), and when none was given or its declared tables do not include
      `fw_push_log` the build adds a start-up problem, module `push`, key `fw_push_log`: "the table
      fw_push_log is not registered with the partition manager: add
      partitions.WithTable(push.LogTable()) to partitions.Build, give the result to this Build with
      push.LogPartitions(parts), and build the partitions before this module". The `redis` and
      `platform` drivers need neither and are not checked. `Build`'s positional parameters and
      `NewPostgresLog(db)` did not change. A host that creates the tables itself
      (`ExternalMigrations`, amendment 16) registers the table the same way.
    - **The migration** `V0002__partition_push_log.sql` (one transaction, like every migration
      file), in this order: create `fw_push_log_head`; `LOCK TABLE fw_push_log IN ACCESS EXCLUSIVE
      MODE`, so that no relay of the previous version logs between the next statement and the drop;
      insert the head row with `last_id = coalesce(max(id), 0)` of the old table (`trimmed_id` 0);
      drop the old table; create the partitioned one, with no partition and no DEFAULT partition;
      add the constraint `fw_push_log_id_after_migration CHECK (id > N)`, N being the head's
      `last_id` (so `id > 0` on a new database). N is known only when the file runs, so the last
      statement is built in a `DO $$ ... EXECUTE format(...) $$` block; both migration runners run
      it (Go sends the file as one simple-protocol request; Java's `Statement.execute` with escape
      processing off was checked with the PostgreSQL JDBC driver 42.7.14, which does not split
      inside the dollar quotes). **The old rows are not copied.**
    - **What the upgrade means for connected clients.** The ids go on from the old table's highest.
      The new table is empty, so `Trimmed` is `last_id`: a client that resumes from an id below it
      gets `reset` with reason `retention` and reloads its state (section 7), once; a client that
      had the newest push loses nothing and gets no reset. An instance of the new version holds no
      push from before the upgrade in its memory either.
    - **What it means for a rolling deploy.** An instance of the previous version that is still
      running after the migration behaves as follows. Its relay computes `max(id) + 1`. On the
      emptied table that is 1, which the `CHECK` refuses (N is at least 1 on a database that ever
      logged a push): the run rolls back, the pushes stay in `fw_push_outbox`, and a relay of the
      new version logs them when it takes the lock. Without the check they would be logged under
      ids every client has already passed and never be delivered. Once the table holds a row of the
      new version, the old relay's `max(id) + 1` is above N and above every id logged, and the next
      new relay continues above it (`GREATEST`); two relays never interleave, because each holds
      the locks of the outbox rows it took (`FOR UPDATE`) until it commits. Its retention still
      deletes rows, which `Trimmed` reports (the oldest row kept minus one). Its hub reads the new
      rows, but its `Trimmed` on the emptied table is 0: a client it serves from the log (one
      further back than `push.recent` pushes) can miss pushes logged before the upgrade without a
      reset. So stop the instances of the previous version soon after the migration ran, as a
      rolling deploy does. A Go and a Java host on one database must both be of this version
      (amendment 14).
    - **Tests** (Go `go/push/pglog_test.go`, Java `PostgresLogTest`, beside the contract tests of
      section 14, whose test methods pass unchanged on both drivers; only their helpers changed: the
      vector loader stamps rows with the node's clock and sets `last_id`, and "delete up to" moves
      `trimmed_id`): two relays appending at once get distinct ids without a gap in
      commit order; no gap after a relay that rolled back and under many relays; `Prune` moves the
      edge, hides the rows from `ReadAfter` and `Newest`, keeps the newest, never moves back and
      deletes nothing; prunes that wait for a relay together count no removed push twice, pass no
      row the relay committed meanwhile, and with the next prune add up to the pushes removed; with
      stamps out of id order a young row stops the run inside the edge's day while earlier days go
      whole; the ids do not start again
      after every partition was dropped, and `Trimmed` on the empty table is the last id; `Trimmed`
      follows a dropped partition when the edge is behind; the reads use each partition's primary
      key; start-up refuses the `postgres` driver without the registration and names the fix;
      pushes on both sides of midnight are read in order; the migration on a database with rows of
      `V0001` carries the last id over, refuses the previous version's insert by the check, resets
      a client that resumes from an old id and not one that had the newest push, and catches up
      with a row the previous version wrote.
    - **Java** ports the statements above as written; the table declaration (a `Table` of
      `framework-partitions`: `Key.byColumn("logged_at")`, `Interval.DAY`, three ahead, dropped
      after 24 hours); the start-up refusal, with the same module and key and the names of its own
      build methods in the message (`Partitions.tables()` is what it checks); and the migration
      file byte for byte (the checksum in `fw_schema_history` is shared, and a Go and a Java host
      on one database apply it once).
    - **Java, as built (2026-12-03, `framework-push`).** `PushModule.logTable()` is the declaration;
      the application lists `PartitionsModule.builder().table(PushModule.logTable()).build()`. What
      differs from Go:
      - **No `LogPartitions`.** A Java module is not handed another module's service: the push
        module looks `Partitions` up itself when it boots (`App.find`, empty when no module provides
        it, so the `redis` driver needs no partition manager). The refusal is therefore a problem
        of the boot step, reported once the settings' problems (found earlier, when the services
        are built) are gone, not together with them: module `push`, key `fw_push_log`, "the table
        fw_push_log is not registered with the partition manager: add
        PartitionsModule.builder().table(PushModule.logTable()) to the application's modules
        (framework-partitions), or the table to the PartitionsModule the application already has".
        A log given with `Builder.log` is not checked, and Java has no `platform` driver.
      - **Order.** The two modules may be listed in either order: the partition manager's start-up
        pass runs when its service is built, every service is built before any module boots, and
        the relay's loop starts only after every module has started. Both read the application's
        one `InstantSource`.
      - **Statements.** JDBC writes `?` for `$n`, so `Prune`'s cut-off is bound twice.
        `PostgresLogTest` holds the tests listed above and compares the statements and the
        migration files with Go's in this repository.
19. **The in-process watch says when it is open (2026-12-04, owner request; Go and Java).** Go
    `Pushes.Watch(ctx, cx, topics, onEntry, opts ...WatchOption)` and Java
    `Pushes.watch(context, topics, onEntry)` subscribe a server-side reader (the live bridges of the
    server-rendered UI) to concrete topics, under the rules of a stream (client isolation, the
    stream limits, revocation, the drain) but without a ticket or a `Last-Event-ID`: the watch starts
    at the hub's position when it opens. A caller that reads state and then keeps it current must
    know when that position is fixed, or a change between its read and the opening is lost until the
    next push. So the watch says it:
    - **Go** `push.OnOpen(fn func()) WatchOption`; **Java** the overload
      `watch(Context, List<String>, EntryConsumer, Runnable onOpen)` (the three-argument form passes a
      no-op).
    - The function is called once, on the watching goroutine or thread, as soon as the stream is in
      the hub, before the first entry. From then on every push the watch may receive whose
      transaction commits after the call is passed to `onEntry`: it is logged with an id above every
      id logged before it, so above the hub's last dispatched id, and the hub dispatches every id
      above that to the streams it holds.
    - It is not called when the watch returns or throws before opening: no topics or too many, a
      malformed topic, the stream limit, the server's drain, and in Go `ErrPlatformDriver`.
    - **Every driver honours it** because the hub, not the log driver, hands entries to streams: the
      signal is given once the stream is registered with the hub, the same for A1 (`postgres`) and A2
      (`redis`), and for any driver behind the `Log` interface. There is no memory driver in Go or Java
      (Java's `MemLog` is a test double of the hub's tests).
    - **The bridges wait for it** (server-rendered UI contract section 17 rule 4; long-running
      operations section 18 decision 7): Go `fwui.Live` and Java `PushLive.stream` start the watch,
      wait for the signal, the watch's end, the request's end or two seconds, whichever comes first,
      and only then render the first patch. Past two seconds they render anyway, as before the signal
      existed. The wait is not configurable.
    - Tests (each fails without the signal): on both drivers, a push committed right after the signal
      is the watch's first entry, a push dispatched before it is not delivered, and the signal is
      called once, before any entry (Go `watch_test.go`, Java `DeliveryTest` and
      `RedisDeliveryTest`); a watch that cannot open never signals; and in each bridge a stream is
      open when the first render runs and a push committed inside that render is rendered again
      (Go `live_test.go`, Java `PushLiveTest`).

## 18. A service publishes through the gateway; only the gateway hosts (owner ruling 2026-12-18)

Until this ruling a service chose between hosting push itself (`postgres`, `redis`) and publishing
through the platform's gateway (`platform`, amendment 17, Go only). Seroni is tied to the platform
([Seroni and the Logres platform](standalone.md) section 0), and hosting streams is the platform's work:
a second place to hold them, in four languages, served nobody. So:

1. **One way.** A service's push is written to its outbox as a `PUSH` row, in the transaction of the
   change, and the Logres push gateway delivers it. A service holds no stream, log, relay, hub,
   subscribe route, stream token or `fw_push_*` table. The guarantee of this contract is the gateway's:
   a push is sent only if its transaction commits; the pushes of one message group (by default one
   topic) of one application arrive in outbox order; across groups there is no order.
2. **A host is the gateway.** The Go module keeps the host (sections 3 to 8, the `postgres` and `redis`
   drivers, `MultiApplication`), because the gateway is built on it. A Go module that is not a
   multi-application host refuses `postgres` and `redis` at start-up with a problem on `push.driver` that
   says hosting is the gateway's. Java, Rust and TypeScript have no host: the code is deleted.
3. **The service side, every language** (amendment 17 is the Go text; the row is byte for byte the
   vector `conformance/outbox/outbox-push.json`, which every language runs, with its `invalidPushes`):
   - declaring topics and their rules (section 1, section 6.3's rule declaration);
   - the plan step and the publish methods outside a use case (in the caller's transaction, and alone),
     each writing the `PUSH` row with the instant wake-up statement of amendment 17;
   - the options of amendment 17: no message group, a message group, the push's id, a client other than
     the Context's;
   - minting tickets with `push.ticket.key`, and the JWKS of that key;
   - the rules-and-keys sync through the integration module (`POST /api/applications/{app}/push/sync`,
     category `PUSH`, a full replace), by the `sync` command and at start-up when on-boot sync is set;
   - long-running operations and workflows publish their progress the same way.
4. **Settings.** `push.max-data-bytes` and `push.ticket.key` (a secret, required). `push.driver` is
   still read: its only value for a service is `platform`, which is also the default; `postgres` and
   `redis` are a start-up problem that names this ruling (in Go, unless the module is a
   multi-application host, whose default stays `postgres`). The key is read so that an old value gets
   that text and not a generic "not one of" error. Every other `push.*` setting of section 10
   is a host setting; a service that sets one is not refused (the value is ignored with one warning), so
   a configuration file written before the ruling still starts.
5. **No local stand-in.** There is no memory, log or test driver. With no platform running the rows
   wait in the outbox, as events and dispatch jobs do. A test asserts on the plan it got back or reads
   the `PUSH` rows from `outbox_messages`; each language's test kit has a helper that returns them.
6. **Not available to a service**, because the gateway owns the streams: a cursor (`Cursor` answers
   empty, section 9.1's snapshot rule becomes "read the state once more when the stream reports
   `subscribed`"); ending streams (the gateway ends those of a platform sign-out and of a revoked field
   login itself); the in-process watch (amendment 19). **The server-rendered bridges** (Go `fwui.Live`,
   Java `PushLive`, Rust `seroni-ui` live) therefore refresh on their fallback poll, by default every
   15 seconds. **Decided by the owner on the same day:** a server-rendered page may instead listen to
   the gateway from the browser and ask the service for a re-render when a push arrives
   ([server-rendered UI](server-rendered-ui.md) section 21). The page's element (`<fc-push>`) gets a
   ticket from the service's ticket route, subscribes at the gateway with it, and on a push, on
   `subscribed` and on `reset` makes Datastar fetch a fragment; the service still holds no stream. The
   bridges stay, for a service without a gateway address. Built in Go and in TypeScript (`@seroni/ui`
   `PushListeners`, `@seroni/kit` `PushListener`); Java and Rust follow.
7. **Clients.** A reader's base URL is the platform's (`{platform}/api`): `POST /api/push/subscriptions`,
   `GET /api/push/stream`, `GET /api/push/keys`. The application still mints the tickets, in its own
   route; the gateway verifies them with the synced keys and applies the synced rules. A ticket grants
   its topics to whoever holds it, so the route that mints one is the access check. The server-rendered
   UI's ticket route (`POST {ui prefix}/push/ticket`, [server-rendered UI](server-rendered-ui.md)
   section 21 rule 4) is one such route, built into the UI module: it applies the declared rules to the
   signed-in `Context` before it mints.
8. **Tables.** A service's module contributes no migrations. A database that ran the `push` migration
   set keeps `fw_push_outbox`, `fw_push_log` and `fw_push_log_head` unused; they may be dropped by hand.
   The set stays in the Go module for a host.
9. **Vectors.** Every language runs `topics.json` (its topic, type, data and pattern cases; the
   `rules` cases evaluate a rule against a Context, which was the host's alone until the
   server-rendered UI's ticket route: a language that builds that route evaluates rules in the service
   and runs the `rules` cases too, [server-rendered UI](server-rendered-ui.md) section 21 rule 4),
   the JWKS case of `tickets.json`, `outbox/outbox-push.json`, and the new `mint.json`: a fixed seed,
   clock and claims, and the exact ticket each language must mint (Ed25519 signatures are
   deterministic), so that the gateway verifies a ticket whichever language signed it. `wire.json`,
   `replay.json`, `spelling.json`, `issued-before.json` and the verification cases of `tickets.json` are
   the host's, run by Go.
10. **Before production.** The gateway's load and isolation tests on the target environment
    (`docs/push-gateway-spec.md` of the platform repository) are not done; they and their fixes come
    before an application built on this framework goes to production.
11. **As built (2026-12-18), and what earlier sections no longer describe.**
    - **Go.** `Build` without `MultiApplication` is a service: default driver `platform`, the hosted
      drivers refused, no migration set (`ExternalMigrations` stays as a no-op, `Migrations()` stays for
      a host), one warning for host settings that are set. Every `usecase.Push` step is a `PUSH` row:
      `usecase.WithPlatformPushes` and the `OPTION_UNSUPPORTED` refusal of amendment 17 are gone, and
      `Pushes.RunnerOption()` carries only the data limit. `Publish`, `PublishAlone` and `Publication.Options`
      take the step's four options (`usecase.PushID`, `PushMessageGroup`, `PushUngrouped`,
      `PushClientCode`), so a publish outside a use case writes the same row; a host refuses them with
      `ErrHostOptions`. `Pushes.Watch`, `push.OnOpen` (amendment 19)
      and `logres.PushHolder` are removed; `Cursor`, `HasCursor`, `EndStreams` and `EndPrincipal` stay
      for the host and answer empty, false and `ErrPlatformDriver` to a service. `fwui.Live` keeps its
      signature and polls (`WithDebounce` is removed). Test helper: `pushtest.Written`. The host's own
      tests run through an unexported seam. `go/examples/push-demo` is a multi-application host of one
      application; it measures the host and not the gateway's whole path (it writes to its own log).
    - **Java.** `Pushes.declare(app)`, `Pushes.builder(boot, database)` with `topic`, `publicTopic`,
      `useCases`, `outbox`; `publish`, `publishAlone`, `ticket`, `ticketWith`, `jwks`, `rules`;
      `Push.withId`, `withClientCode`, `withMessageGroup`, `withoutMessageGroup`;
      `OutboxWriter.writePushes`; the sync as `DefinitionSync.Category.PUSH` through
      `FlowCatalyst.Builder.pushes`. `PushLive.stream` keeps its signature and polls. The host, the Redis
      driver, the migrations and `PushHolders` are deleted. Test helper: `OutboxTesting.pushes`.
    - **Rust.** `seroni_push::PushModule` (`topic`, `public_topic`, `rule`) and a built `Pushes`
      (`publish`, `publish_batch`, the `_alone` forms, `ticket`, `ticket_with`, `jwks`, `gateway_sync`,
      `configure_runner`); the runner always writes `PUSH` rows (`with_platform_pushes` is gone);
      `seroni-logres` feature `push` with `ModuleDefinitions::pushes`; `seroni_ui::live_stream` polls.
      The hub, the logs, the wire and the migrations are deleted. Test helper:
      `seroni_test::outbox_pushes`. Rust workflows publish the progress push
      as Go does: `WorkflowPushes::new(&pushes)` given to `Workflows::with_pushes`, the throttle
      on `WorkflowConfig::progress_interval`.
    - **TypeScript.** `pushModule(rules)`, `buildPushes`, `Pushes` (`push`, `andPush`, `publish`,
      `publishBatch`, the `Alone` forms, `ticket`, `jwks`, `gatewaySync`); the hub, the logs, the memory
      driver and the migrations are deleted. Test helper: `writtenPushes` in `@seroni/testing`. The
      browser client's tests run against an in-test gateway that speaks `wire.json`.
    - In every language `push.driver` is read as text so that `postgres`, `redis` and `memory` get the
      ruling's message; the twelve host settings of section 10 stay declared, ignored, and named in one
      warning when set.

