# Contract: standalone mode (platform-independent operation)

Status: Stage 1 (2026-12-13). Every capability in the framework can run in production without the
FlowCatalyst platform, backed by PostgreSQL (plus optional Redis and any standard OIDC identity
provider). Attaching the platform integration module (`go/flowcatalyst`, `framework-flowcatalyst`,
`fw-flowcatalyst`) upgrades delivery, identity, mail, and admin sections to the platform without
changing domain code.

---

## 1. Dependency rule

No core framework module, package, or crate (`core`, `db`, `redis`, `locks`, `partitions`,
`usecase`, `outbox`, `http`, `httpclient`, `auth`, `longrun`, `workflow`, `process`, `mail`,
`clientlifecycle`, `flags`, `clientsettings`, `secrets`, `objectstore`, `doclinks`, `protect`,
`measure`, `filesign`, `mcp`, `admin`, `push`) may depend on the platform integration module.

Dependency flows strictly **from** the platform module **into** the framework modules (Go:
`go/flowcatalyst`; Java: `framework-flowcatalyst`; Rust: `fw-flowcatalyst`).

---

## 2. Production PostgreSQL outbox & dispatch worker

A standalone service uses the same `outbox_messages` table (`usecase` migrations) as an integrated
service — zero additional migrations and byte-identical `conformance/migrations/`.

Packages:
- Go: `github.com/flowcatalyst/framework/go/outbox`
- Java: `io.flowcatalyst.framework.outbox` (in `framework-data`)
- Rust: `fw_usecase::outbox_worker` (in `fw-usecase`)

### 2.1 Claiming and multi-replica safety

Rows are claimed atomically using PostgreSQL `FOR UPDATE SKIP LOCKED`:

```sql
WITH candidate AS (
    SELECT id
      FROM outbox_messages
     WHERE status = 0
       AND type = ANY($2)
       AND (
           (retry_count = 0 AND (
               type <> 'DISPATCH_JOB'
               OR COALESCE(NULLIF(payload::jsonb->>'scheduledFor', '')::timestamptz, created_at) <= $1
           ))
           OR (retry_count > 0 AND updated_at <= $1)
       )
     ORDER BY created_at, id
     LIMIT $3
     FOR UPDATE SKIP LOCKED
)
UPDATE outbox_messages m
   SET status = 9, updated_at = $1
  FROM candidate c
 WHERE m.id = c.id
 RETURNING m.id, m.type, m.message_group, m.payload, m.retry_count, m.client_id, m.headers
```

Status codes match the platform outbox processor:
- `0` — pending (waiting to be claimed, or scheduled for a future instant)
- `9` — in progress (claimed by a worker replica)
- `1` — handled / completed
- `2` — dead-lettered (expired, rejected, malformed, or retries exhausted)

### 2.2 Delivery semantics

- **Expiry (`DISPATCH_JOB`):** If `payload.expiresAt` is set and `<= now`, the row is marked `status = 2`
  with `error_message = 'EXPIRED'` and the handler is not invoked.
- **Ack:** Row transitions to `status = 1, updated_at = now, error_message = NULL`.
- **Defer (`delay > 0`):** Row transitions to `status = 0, retry_count = retry_count + 1, updated_at = now + delay`.
- **Reject (`reason`):** Row transitions to `status = 2, updated_at = now, error_message = reason`.
- **Transient error:** Exponential backoff `min(baseBackoff * 2^retry_count, maxBackoff)` (defaults:
  `baseBackoff = 5s`, `maxBackoff = 5m`, `maxRetries = 10`). When `retry_count + 1 >= maxRetries`,
  the row transitions to `status = 2` (dead-letter).
- **Crash recovery:** A recovery sweep (every `30s`, default lease `5m`) resets stuck rows
  (`status = 9 AND updated_at < now - lease`, served by `idx_outbox_messages_stuck`) back to
  `status = 0, retry_count = retry_count + 1, updated_at = now, error_message = 'lease expired'`.
- **Retention pruning:** A periodic sweep (default `1h`) deletes handled rows older than `retention`
  (default `7d`; `0` disables pruning) in batches (`LIMIT 1000`).

### 2.3 Routing and targets

- `DispatchTarget(endpoint)` returns `"http://standalone.invalid/dispatch/" + endpoint` (or
  `"http://standalone.invalid/dispatch"` when `endpoint == ""`). The RFC 2606 `.invalid` host
  ensures rows written for standalone delivery are never delivered over HTTP if a platform is later
  pointed at the same database.
- `OnDispatch(endpoint, handler)` registers a dispatch handler for a named endpoint (durable timers,
  in-app process managers, etc.).
- `ServeLongRuns(runs)` calls `runs.DeliverTo(app, DispatchTarget("long-runs"))` and routes
  deliveries to `runs.Deliver(ctx, cx, d)`. Allowed in **every environment including production**;
  refuses a `Runs` instance built with `WithLocalDelivery()`.
- `ServeWorkflows(wf)` calls `wf.DeliverTo(app, DispatchTarget("workflows"))` and routes deliveries
  to `wf.Deliver(ctx, cx, d)`. Allowed in **every environment including production**; refuses a
  `Workflows` instance built with `WithLocalDelivery()`.
- `OnEvent(pattern, handler)` registers in-process event listeners (exact event type code, trailing
  `*` prefix match such as `orders:*`, or `*`). Events with no matching handler are marked
  `status = 1` so `outbox_messages` does not grow unbounded.
- `OnAudit(handler)` registers an optional audit-log handler; by default `AUDIT_LOG` rows are marked
  `status = 1`.
- `OnMail(handler)` / `ServeMail(mails)` claims and delivers `MAIL` rows. If no mail handler is
  registered, `MAIL` rows are **not** included in the claim type filter.

### 2.4 Concurrency, context, and observability

- Default options: `pollInterval = 250ms`, `batchSize = 16`, `concurrency = 4`, `lease = 5m`,
  `baseBackoff = 5s`, `maxBackoff = 5m`, `maxRetries = 10`, `retention = 7d`.
- Each delivery builds a `Context` with `PrincipalKind.SERVICE` (`svc_outbox_worker`), the row's
  `clientCode` / `client_id` (falling back to `ClientId.PLATFORM`), `correlationId`, and the outbox
  row `id` as both `causationId` and `executionId`.
- Runs as background loop `outbox-worker`. Graceful shutdown stops claiming and waits for in-flight
  deliveries within `app.shutdown.drain`.
- Emits an OTel consumer span per delivery (`outbox <type>`) and Prometheus counter
  `fw_outbox_worker_deliveries_total{type, outcome}`.
- **Mutual exclusion:** Never run the standalone outbox worker and the platform outbox processor
  against the same `outbox_messages` table simultaneously.

---

## 3. Standard OIDC `ClaimsMapper` in `auth`

The `auth` module works with any standard OIDC provider (Keycloak, Auth0, Microsoft Entra ID,
AWS Cognito, Okta) without requiring FlowCatalyst-specific JWT claims.

- **Default behaviour is unchanged:** Without custom options, `auth` parses FlowCatalyst's claim
  layout (`type`, `tier`, `client_id`, `clients`, `applications`, `roles`) and requires
  `token_use = "api"` on access tokens, keeping 100% compatibility with existing services and
  `conformance/auth/` vectors.
- **`ClaimsMapper` hook:**
  - Go: `auth.WithClaimsMapper(fn)` on `Declared.Build` and `NewPlatformTokens`
  - Java: `Auth.Builder.claimsMapper(mapper)` and `PlatformTokens.Builder.claimsMapper(mapper)`
  - Rust: `AuthConfig::with_claims_mapper(...)`
  - Signature receives the verified JWT claim map (`map[string]any` / `Map<String, Object>` /
    `&serde_json::Map<String, Value>`) and `withScopes bool`, returning `(Principal, bool)`.
- **Access-token `token_use` & audience policy:**
  - Standard OIDC providers often omit `token_use: "api"` or issue access tokens with a custom API
    audience (`aud`) distinct from `iss`.
  - Options:
    - `AccessTokenAudience(aud)` — expected `aud` for bearer access tokens (defaults to `issuer`).
    - `RequireTokenUse(value)` — expected `token_use` claim on access tokens (defaults to `"api"`;
      pass `""` to allow standard OIDC access tokens that omit `token_use`).

---

## 4. Standalone SMTP driver in `mail`

Extends `mail.driver` (`platform` | `log` | `smtp`):

- `mail.driver = smtp` is permitted in every environment including production.
- Settings under the claimed `mail` component:
  - `mail.smtp.host` — SMTP server hostname (required when `mail.driver=smtp`).
  - `mail.smtp.port` — TCP port (`1..65535`, default `587`).
  - `mail.smtp.from` — envelope & `From:` header sender address (required when `mail.driver=smtp`;
    rejects CR/LF characters).
  - `mail.smtp.username` — optional SMTP AUTH username.
  - `mail.smtp.password` — optional `Secret` SMTP AUTH password.
  - `mail.smtp.tls` — enum `starttls` (default), `tls` (implicit TLS, e.g. port 465), or `none`
    (refused outside `APP_ENV` `local` or `test`).
- **Transactional delivery:** `Mails.Mail(cx, m)` / `Mails.Send(...)` writes the exact same `MAIL`
  outbox row inside the database transaction as `mail.driver=platform`. Wiring
  `worker.ServeMail(mails)` (or calling `mails.SendSMTP(ctx, item)`) sends the message via SMTP
  after commit with automatic retries and crash recovery.
- **Security invariants (unchanged):**
  - Header values (`From`, `To`, `Subject`, `Reply-To`) reject CR/LF to prevent SMTP header injection.
  - No attachments; S3 presigned URLs are refused in bodies.
  - Recipient addresses and SMTP passwords are never logged or placed on tracing spans.

---

## 5. Standalone-first CLI scaffolding (`fw new`)

`fw new <dir> [--lang go|java|rust] [--standalone] ...`:

- Supports `--standalone` to scaffold a service wired strictly to PostgreSQL (with the standalone
  `outbox` worker delivering durable timers, standard OIDC `auth` config, and zero dependency on
  `flowcatalyst` / `framework-flowcatalyst` / `fw-flowcatalyst`).
- Without `--standalone`, `fw new` continues to scaffold the FlowCatalyst-integrated service so all
  existing template checks and documentation remain compatible; both modes are verified in CI.
