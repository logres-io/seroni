# Contract: Seroni and the Logres platform (what runs without it)

Status: Stage 2 (2026-12-18, owner ruling). **Seroni is the application framework for the Logres
platform. A service is developed and tested without the platform; in production it needs it.**

## 0. The position, and why

A business service needs more than its own code and database: its events and jobs must be delivered
(in order, with retries, without duplicates), its audit trail kept, its mail and push sent, its users
signed in, its clients onboarded and offboarded. Logres does these once, as a platform, with one console
to see them in.

Stage 1 of this contract (2026-12-13) promised that every capability also ran on PostgreSQL alone, and
shipped an in-process outbox worker to keep the promise. Within a week it was a second message router,
written four times, whose four copies already disagreed with each other and with this contract on how a
row is claimed and what a deferral costs; and the first requests for the things a router needs (a view of
what is waiting, replay, limits) had arrived. That is the platform's work. A framework that repeats it
does it worse, in every language it supports.

So the rule is:

1. **Anything that crosses a process boundary has one production implementation, the platform**: events,
   dispatch jobs, the audit trail, push, usage, sign-in, the client lifecycle. The framework writes to
   the outbox and receives deliveries; it delivers nothing itself.
2. **Development and tests do not need a platform running.** Long-running operations (and workflows, in
   Go and TypeScript) have local delivery, mail and metering have a `log` driver, and a fake platform stands in for the rest;
   each is refused outside `APP_ENV` `local` and `test`. The platform's own development binary runs all
   of it on one machine when the real thing is wanted.
3. **The core never depends on the integration module** (section 1). That is a rule of layering, kept
   because it keeps the core's tests fast and its packages honest, not a promise of independence.
4. **Mail is the one exception**: a service may send its own mail (section 4), simply and without a
   durability promise, because every framework can and the platform's mail is not always wanted.

What this costs: nobody can adopt the framework first and the platform later, and a service cannot run
where the platform cannot be reached. A service still serves requests while the platform is down, since
the platform is not on the request path; what it has written waits in its outbox.

---

## 1. Dependency rule

No core framework module, package, or crate (`core`, `db`, `redis`, `locks`, `partitions`,
`usecase`, `http`, `httpclient`, `auth`, `longrun`, `workflow`, `process`, `mail`,
`clientlifecycle`, `flags`, `clientsettings`, `secrets`, `objectstore`, `doclinks`, `protect`,
`measure`, `filesign`, `mcp`, `admin`, `push`) may depend on the platform integration module.

Dependency flows strictly **from** the integration module **into** the framework modules (Go:
`go/logres`; Java: `seroni-logres`; Rust: the `seroni-logres` crate; TypeScript: `@seroni/logres`).

---

## 2. The outbox and who reads it

The framework writes the outbox and has no delivery engine (owner ruling 2026-12-18). Stage 1 of this
contract shipped an in-process worker that claimed `outbox_messages` rows and ran them (`go/outbox`,
Java `io.logres.seroni.outbox`, Rust `seroni_usecase::outbox_worker`, TypeScript `OutboxWorker`). It is
removed in every language: it was a second router, in four implementations, for the work the platform
exists to do.

### 2.1 What a service writes

A use case writes rows to `outbox_messages` in its own transaction (write-path contract). The table and
its rows are the same with and without the platform. Six row types exist:

| Type | Written by | Ingestion endpoint (2.2) |
|---|---|---|
| `EVENT` | every use case that succeeds | `POST /api/events/batch` |
| `DISPATCH_JOB` | dispatch steps, workflows, long-running operations, the client lifecycle | `POST /api/dispatch-jobs/batch` |
| `AUDIT_LOG` | every use case that succeeds | `POST /api/audit-logs/batch` |
| `MAIL` | `mail` with `mail.driver=platform` | `POST /api/mail/batch` |
| `PUSH` | `push` with `push.driver=platform` | `POST /api/push/batch` |
| `USAGE` | `metering` with `metering.driver=platform` | `POST /api/usage/batch` |

### 2.2 An outbox needs a consumer

1. Nothing in a service reads, delivers or deletes outbox rows. A table with no consumer grows without
   limit.
2. The consumer is the Logres outbox poller (`logres outbox`), run beside the service's database. It
   reads the table in message-group order, posts each row type in batches to its endpoint under one
   target URL, reads one result for each item, and deletes the rows that were accepted.
3. The target is the Logres platform. The poller takes any target URL, so it can also post to a service
   that implements the same ingestion endpoints (answering `{"results": [{"id", "status", "error"?}]}`
   with one entry for each item, and the HTTP statuses as the platform does: `401`, `403`, `429` with
   `Retry-After`, `5xx`). That is a property of the poller. The framework does not support or test a
   target other than the platform.
4. The poller authenticates with a client-credentials token from a token endpoint that is configured
   separately from the target, with a fixed token, or with no `Authorization` header for a target on a
   private network.
5. One consumer for one table. Two pollers elect a leader; nothing else may claim rows.

The endpoints, the item documents and the per-item statuses are the platform's ingestion contract; this
contract does not restate them.

### 2.3 Delivery back to a service

A dispatch job or an event reaches a service as a signed HTTP request to the integration module's
receivers (Logres integration contract: signature and timestamp headers, the client header, the
acknowledge or try-later answer). Workflows, long-running operations, the client lifecycle and process
managers run from these deliveries and from nothing else in production.

### 2.4 What works with no platform (development and tests)

| Capability | Without a consumer |
|---|---|
| `push` | nothing: the `PUSH` rows are written and wait for the platform's poller; a service hosts no stream ([push](push.md) section 18) |
| `metering` | `metering.driver=log`, `APP_ENV` `local` and `test` only |
| `longrun`, `workflow` | local delivery, `APP_ENV` `local` and `test` only |
| `mail` | `log` in `APP_ENV` `local` and `test`; `smtp` and `custom` anywhere (section 4) |
| events, dispatch jobs, audit | the rows are written and wait for the platform's poller; tests read them from the table |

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
  - TypeScript: the `claimsMapper` option of `@seroni/auth`'s module (a `ClaimsMapper`; `oidcClaimsMapper(...)` is
    a ready-made one for standard providers, `defaultLogresClaimsMapper` the default), with `accessTokenAudience`
    and `requireTokenUse` for the policy below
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

## 4. Mail without the platform

`mail.driver` has two direct drivers, `smtp` (built in) and `custom` (a sender the application gives):
[mail](mail.md) sections 4 and 6. They write no outbox row, send once the use case has committed, and
are not durable; a mail that must not be lost goes through the `platform` driver or is sent from a
dispatch job's handler.

---

## 5. Scaffolding

`seroni new` scaffolds one kind of service for each language: the one that uses the Logres platform.
The `--standalone` flag of Stage 1 is removed.
