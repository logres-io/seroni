# Contract: feature flags

Status: accepted 2026-12-01 (owner rulings of 2026-12-01). Language-neutral where it says so; Go and
Java names where the shape matters. Built in Go and Java, and in TypeScript 2026-12-17 (`@seroni/flags`,
the four drivers, the admin section and the vectors of section 9). The
experimental Blood port has the evaluation, the four drivers and the admin API (database and Redis) ([`blood/README.md`](../../blood/README.md)).

Builds on: [core](core.md) (`ClientId`, `Context`, `MonotonicClock`, `Metrics`, `Health`),
[config and code](config-and-code.md) (definitions are code, values are data), [database and
redis](database-and-redis.md), [admin](admin.md) (sections, operators-only gate), and
[flowcatalyst](flowcatalyst.md) (`PlatformClient`, `DefinitionSync`, `X-On-Behalf-Of`).

## 1. What a feature flag is (and is not)

A **feature flag** controls whether a capability or named behaviour variant is active for a given
evaluation context (tenant, principal, tier, roles, or domain attributes) while the application runs:
kill switches, gradual client rollouts, pilot opt-ins, and small algorithm variant selections.

It is **not**:

1. **Deployment configuration or secrets** ([config and code](config-and-code.md),
   [platform-config](platform-config.md)): URLs, pool sizes, API keys and credentials belong in startup
   `Config` and `SecretResolver`.
2. **Per-client business domain data** ([client-settings](client-settings.md)): SLA minutes, retention
   periods, timezones, bag specs, site mappings and flow definitions belong in `clientsettings` or
   domain aggregates.
3. **Authorization (RBAC)**: a feature flag decides whether a capability is enabled for a tenant or
   context; it never bypasses permission checks (`{app}:{domain}:{resource}:{action}`).

**Domain pinning rule.** When a flag governs a multi-step business workflow or offline aggregate (a
trip, delivery job, or yard visit), evaluate it once at workflow start and record the resolved choice
on the aggregate so mid-flight toggles cannot split an active workflow.

## 2. Definitions are code; value kinds are strictly `BOOL` and closed `ENUM`

Every flag is declared once, in code, as a typed value and registered with the flags module at
start-up. Duplicate keys fail start-up. There is no flag list in YAML.

**The framework's own flag (added 2026-12-03; Go and Java; TypeScript too).** The flags module
declares one flag itself, after the application's: `tracing-capture`, `BOOL`, default `false`,
`PERMANENT`, `OPERATORS_ONLY`, not exposed to a client. It keeps every trace of the client it is on
for ([tracing contract](tracing.md) section 7). It is synced and administered like any other flag;
an application that declares the key fails to start, as for any duplicate. So an application that
declares N flags syncs N + 1. In Go it is `flags.TracingCapture`, added by `flags.Declare`; in Java
`Flags.TRACING_CAPTURE`, added by `FlagsModule`, whose builder refuses the key; in TypeScript
`TRACING_CAPTURE_FLAG` (`TRACING_CAPTURE_KEY`), added by `createFlagsModule`.

**Owner ruling (2026-12-01): value kinds are strictly `BOOL` and closed `ENUM`.** Free-form `string`,
`int`, and arbitrary JSON flags are deliberately excluded so feature flags cannot degrade into an
untyped configuration dumping ground.

| Part | Rule |
|---|---|
| `key` | `^[a-z][a-z0-9._-]{0,99}$` (1 to 100 characters); unique within the application |
| `valueType` | `BOOL` or `ENUM` |
| `allowedValues` | empty for `BOOL`; non-empty, unique list of `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$` for `ENUM` |
| `defaultValue` | required, never null; for `ENUM` must belong to `allowedValues` |
| `description` | optional, at most 500 characters |
| `lifecycle` | `RELEASE` (default), `EXPERIMENT`, `KILL_SWITCH`, or `PERMANENT` |
| `governance` | `OPERATORS_ONLY` (default) or `CLIENT_MANAGED` |
| `exposeToClient` | boolean (default `false`); whether the flag is included in `EvaluateClientExposed` for browser/mobile bootstrap |
| `reviewAfter` | optional ISO-8601 date (`YYYY-MM-DD`) signalling when a `RELEASE` or `EXPERIMENT` flag should be reviewed for removal |

## 3. Evaluation context

An `EvalContext` is built explicitly from `Context` (never from thread-locals or `context.Value`)
with optional domain or device attributes:

| Field | Source | Required |
|---|---|---|
| `client` | `Context.client` (canonical id or identifier, or `_platform`) | yes |
| `principal` | `Context.principal` | no |
| `principalKind` | `Context.principalKind` (`USER`, `SERVICE`, `FIELD_WORKER`) | no |
| `tier` | `Context.tier` (`ANCHOR`, `PARTNER`, `CLIENT`) | no |
| `roles` | optional list of role names attached via `WithRoles(...)` | no |
| `attrs` | optional `map[string]string` attached via `WithAttr(key, value)` (e.g. `site`, `partition`, `platform`, `registryVersion`) | no |

## 4. Deterministic evaluation semantics

Evaluation is **pure and strictly in-memory** against an immutable `Snapshot` held in an atomic
reference. Hot-path reads never perform network or database I/O.

Given a declared flag `def`, its runtime `FlagState` from the current `Snapshot` (if present), and an
`EvalContext`, evaluation proceeds strictly top-to-bottom:

1. **Absent from snapshot:** return `def.defaultValue` with reason `CODE_DEFAULT`.
2. **Master kill switch (`state.killed == true`):** immediately return the off value (`false` for
   `BOOL`; `def.defaultValue` for `ENUM`) with reason `KILLED`. Nothing overrides a global kill switch.
3. **Per-client override (`state.clientOverrides`):** look up `evalCtx.client` against both the
   override map key (`clientId`) and any alias `clientIdentifier` recorded on an override entry
   (case-exact O(1) index built when loading the snapshot).
   - If an override exists, evaluate `override.subRules` in order; the first matching rule returns its
     value with reason `CLIENT_RULE` and `ruleId`.
   - Else if `override.value` is present (non-null), return `override.value` with reason
     `CLIENT_OVERRIDE`.
   - Else (an override with only `locked: true` or non-matching `subRules` and null `value`), fall
     through to step 4.
4. **Global targeting rules (`state.rules`):** evaluate in order; the first matching rule returns its
   value with reason `GLOBAL_RULE` and `ruleId`.
5. **Global default (`state.defaultValue`):** if non-null, return it with reason `GLOBAL_DEFAULT`;
   otherwise return `def.defaultValue` with reason `CODE_DEFAULT`.

### 4.1 Invalid or corrupt values on read

Invalid values are rejected on **write** (`400 VALIDATION`). On **read**, if a matched or default
value in a snapshot is the wrong JSON type or an `ENUM` variant no longer in `def.allowedValues`,
evaluation **never throws or crashes**: it logs a throttled `ERROR`, increments
`fw_flags_eval_errors_total{flag}`, and returns `def.defaultValue` with reason `FALLBACK_ERROR`.

### 4.2 Clauses and operators

A rule matches iff **every** clause in `rule.clauses` matches (logical AND; an empty `clauses` list
matches everyone) **and** its optional `rollout` matches.

Clause fields: `attribute`, `op`, `values` (non-empty array of strings).

**Attributes:**
- `"client"`, `"principal"`, `"principalKind"`, `"tier"` — single-valued string fields of `EvalContext`.
- `"role"` — set-valued `EvalContext.roles`.
- `"attr.<name>"` — single-valued entry `EvalContext.attrs[name]`.
- Any unknown attribute name returns `false`.

**Missing-attribute rule (fail-closed):** If a single-valued attribute is absent or empty (`""`), or
if `"role"` is empty, **every operator returns `false`** (including `neq` and `not_in`).

**Operators (fixed set of 7):**

| Operator | Single-valued attribute `v` (non-empty) | Set-valued `"role"` (non-empty `R`) |
|---|---|---|
| `eq` | `v` equals `values[0]` (or any element of `values`) | any `r in R` equals any element of `values` |
| `neq` | `v` equals no element of `values` | no `r in R` equals any element of `values` |
| `in` | `v` equals any element of `values` | any `r in R` equals any element of `values` |
| `not_in` | `v` equals no element of `values` | no `r in R` equals any element of `values` |
| `prefix` | `v` starts with any non-empty element of `values` | any `r in R` starts with any non-empty element of `values` |
| `semver_gte` | `parseSemver(v) >= parseSemver(values[0])` | `false` |
| `semver_lt` | `parseSemver(v) < parseSemver(values[0])` | `false` |

**SemVer parsing:** Accepts optional leading `v`, then `MAJOR.MINOR.PATCH` (non-negative base-10
integers without leading signs), optional `-prerelease` (dot-separated identifiers compared per
SemVer 2.0.0 §11: a prerelease sorts strictly before the release of the same `MAJOR.MINOR.PATCH`,
numeric identifiers compare numerically and sort before alphanumeric), and optional `+build` metadata
(ignored in comparison). Unparseable versions on either side cause the clause to return `false`.

### 4.3 Deterministic percentage rollout

A rule may carry `rollout: { percent: 0..100, bucketBy?: string }`. Default `bucketBy` is `"client"`.

- `percent <= 0`: returns `false`.
- `percent >= 100`: returns `true`.
- `1 <= percent <= 99`:
  1. Resolve `bucketVal` from `bucketBy` (`"client"`, `"principal"`, or `"attr.<name>"`). If empty or
     unknown, return `false`.
  2. Compute `digest = SHA-256(UTF8(salt + ":" + flagKey + ":" + bucketVal))`.
  3. Interpret `digest[0..7]` as an unsigned big-endian 64-bit integer `u`.
  4. Rule matches iff `(u % 100) < percent`.

This matches the platform's OTA update bucketing (`appupdate`) and guarantees monotonic rollouts:
increasing `percent` from 10 to 25 strictly preserves every bucket already in `[0, 10)`.

### 4.4 Client-exposed evaluation (`EvaluateClientExposed`)

Returns a flat map `key -> value` (plus snapshot `revision`) for every declared flag with
`exposeToClient == true`, evaluated against the caller's `EvalContext`. Raw targeting rules and other
clients' overrides are never sent to browsers or mobile devices.

## 5. Drivers

The read contract is one small interface (`SnapshotSource`):

- `Load(ctx, sinceRevision)` → returns `(Snapshot, changed, error)`.
- `Watch(ctx, onChange)` → optional live wake-up stream; returning `ErrWatchUnsupported` falls back
  to polling (`pollInterval`, default 30 s).

Four standard drivers are provided across Go, Java and TypeScript (`@seroni/flags`: `memoryFlagsDriver` and
`createFakeFlags`, `postgresFlagsDriver`, `redisFlagsDriver`, `platformFlagsDriver`):

| Driver | Go package | Java module | Backing & invalidation |
|---|---|---|---|
| `memory` | `go/flags` (`Fake`) | `framework-flags` (`FakeFlags`) | In-process mutable state for unit tests & stubs |
| `database` | `go/flags/flagsdb` | `framework-flags-database` | Shared Postgres tables `fw_feature_flags`, `fw_feature_flag_overrides`, `fw_feature_flag_revisions` + `NOTIFY fw_flags_changed` / `LISTEN` + 60 s poll fallback |
| `redis` | `go/flags/flagsredis` | `framework-flags-redis` | Standalone Redis hash (`fw:flags:<app>:flags`) + revision counter (`fw:flags:<app>:rev`) + Pub/Sub (`fw:flags:<app>:changed`) + 60 s poll fallback |
| `platform` | `go/flowcatalyst` (`PlatformFlags`) | `framework-flowcatalyst` (`PlatformFlags`) | Syncs declarations via `POST /api/applications/{app}/flags/sync`, pulls ETag snapshot from `GET /api/applications/{app}/flags/snapshot`, watches SSE `GET /api/applications/{app}/flags/watch` + 30 s poll fallback |

*Amended 2026-12-24 (owner ruling), the `redis` driver:*

- **The default prefix is the application's own**, `fw:flags:<app>:` (Go `flagsredis.PrefixFor`, Java
  `RedisFlagStores.prefixFor`, TypeScript `redisFlagsPrefix` with the `application` option, which is required
  when no prefix is given). It was `fw:flags:` for everyone, so two applications on one Redis marked each other's
  flags as gone from the code. An application that ran with the old default keeps its records by giving the
  prefix `fw:flags:`, when it is alone on that Redis.
- **A write checks the revision.** A writer reads the revision, then the records, and one script writes only while
  the revision is still that one; otherwise the writer reads again and makes its change again (at most 25 times,
  with a short random wait). Without it a start-up sync could undo what an operator changed at that moment, and
  of two operators' changes one could be lost.

Rust's `PostgresFlagStore` uses the tables of section 6 since the same day (before, it kept one JSON document in a
table of the same name with other columns, which no other language could read); its writer refuses a snapshot whose
revision is no longer the stored one. Rust's `RedisFlagStore` keeps one document per application under
`fw:flags:<app>`, which the other languages do not read.

### 5.1 Resilience & cold-start behaviour (owner ruling 2026-12-01)

- **Running failure (`staleIfError`):** when a refresh fails, the previous `Snapshot` continues to be
  served without error; a `WARN` is logged and the informational health check reports degraded once
  snapshot staleness exceeds the configured threshold (default 5 minutes).
- **Cold start:** default `OnBootError = UseDefaultsAndRetry` — start-up does **not** fail when the
  backing store or platform is unreachable; code-declared defaults are served while the background
  refresh loop retries. Strict environments may opt into `FailBoot`.

## 6. Storage (database driver, shared between Go, Java, Rust and TypeScript)

Migration set id `flags`, applied to the default PostgreSQL database (`V0001__create_feature_flags.sql`,
verified byte-for-byte in `go/internal/conformance/shared-files.txt`):

- `fw_feature_flags`: `(flag_key TEXT PRIMARY KEY, value_type TEXT, allowed_values JSONB, code_default JSONB, description TEXT, lifecycle TEXT, governance TEXT, expose_to_client BOOLEAN, review_after DATE, in_code BOOLEAN, killed BOOLEAN, default_override JSONB, rules JSONB, salt TEXT, version BIGINT, updated_at TIMESTAMPTZ)`
- `fw_feature_flag_overrides`: `(flag_key TEXT, client_id TEXT, value JSONB, sub_rules JSONB, locked BOOLEAN, version BIGINT, updated_at TIMESTAMPTZ, PRIMARY KEY (flag_key, client_id))`
- `fw_feature_flag_revisions`: `(singleton SMALLINT PRIMARY KEY CHECK (singleton = 1), revision BIGINT NOT NULL DEFAULT 1, updated_at TIMESTAMPTZ NOT NULL)`

Every write increments `fw_feature_flag_revisions.revision` and executes
`SELECT pg_notify('fw_flags_changed', revision::text)` in the same transaction so rolled-back writes
notify nobody.

## 7. Headless admin section & governance (owner ruling 2026-12-01)

Module: `go/flags/flagsadmin` (Go), `framework-flags-admin` (Java), `FlagsAdminService` in `@seroni/flags`
(TypeScript). Section id `flags`, path
`/admin/flags`, headless (operations, permissions, navigation entry, and direct in-process methods for
server-rendered pages).

**Permissions (`{app}:admin:flags:*`):**

| Permission | Scope | Grants |
|---|---|---|
| `{app}:admin:flags:view` | Client or operator | List/get flags. Non-operators see only `CLIENT_MANAGED` flags and only their own client's override. |
| `{app}:admin:flags:manage-client` | Client or operator | Set/delete client override for caller's own client on `CLIENT_MANAGED`, unlocked flags (`403 FLAG_LOCKED` or `403 FLAG_OPERATORS_ONLY` otherwise). |
| `{app}:admin:flags:manage` | **Operators only (`ANCHOR`)** | Master kill switch, global default, global rules, any client override, lock/unlock, delete orphaned flag, and evaluation simulator. |

**Start-up invariant:** Operations requiring `{app}:admin:flags:manage` are declared `operatorsOnly()`.
`Admin.operatorsOnlyPermissions` collects both section-level and per-operation `operatorsOnly()`
permissions so start-up and platform `sync` refuse any `clientManaged` role granting
`{app}:admin:flags:manage` (directly or via wildcard `{app}:admin:*:*` / `{app}:admin:flags:*`).
Applications whose entire admin area is `Admin.OperatorsOnly()` pass the `OperatorsOnly()` option so
the entire `flags` section is operators-only.

**Operations under `/api/admin/flags`:**

| Operation id | Method & path | Permission | Operators-only |
|---|---|---|---|
| `listAdminFlags` | `GET /api/admin/flags` | `view` | area option |
| `getAdminFlag` | `GET /api/admin/flags/{key}` | `view` | area option |
| `updateAdminFlag` | `PATCH /api/admin/flags/{key}` | `manage` | **yes** |
| `setAdminFlagClientOverride` | `PUT /api/admin/flags/{key}/clients/{clientId}` | `manage-client` (or `manage` for other clients/locks) | no (enforced in handler + lock check) |
| `deleteAdminFlagClientOverride` | `DELETE /api/admin/flags/{key}/clients/{clientId}` | `manage-client` (or `manage` for other clients/locks) | no (enforced in handler + lock check) |
| `simulateAdminFlag` | `POST /api/admin/flags/{key}/simulate` | `manage` | **yes** |

*Amended 2026-12-24 (owner ruling):*

- **The store decides, at the write.** A change by somebody who is not an operator carries `asClient` (Go
  `ClientOverrideInput.AsClient`, `DeleteOverrideInput.AsClient`), and the store refuses it unless the flag is
  `CLIENT_MANAGED` and the override is not locked: in PostgreSQL while it holds the flag's row, in Redis under the
  revision check of section 5. Before, only the admin service checked, ahead of the write, and an operator's lock
  set in between was passed. The platform makes this check itself.
- **Every change of section 7 has an audit row** in the database driver, in the change's own transaction (no row,
  no change), when the application has the outbox: Go and Java see the table `outbox_messages` in the flags'
  database at the start, TypeScript is given `postgresFlagsDriver(db, { application })`, Blood always writes it.
  Entity type `FeatureFlag`, entity id the key, operation `UpdateFeatureFlag`, `SetFeatureFlagClientOverride`,
  `DeleteFeatureFlagClientOverride` or `DeleteFeatureFlag`, and as data what was asked for: `killed`,
  `defaultOverride`, `rules`; `clientId`, `value`, `subRules`, `locked`; `null` for a value that was cleared.
  The start-up sync writes none. With the platform driver the platform writes the row. Redis has no transaction
  with the outbox, so its driver writes none.
- **Every change is one log line**, whatever the driver: `feature flag changed` at INFO with `operation`, `flag`,
  `for_client`, `principal`, `operator` and `correlation_id`, never the value. A page of the application's own
  that calls the manager directly calls `LogChange` (Go), `logChange` (TypeScript) too.

Rust has no flag administration, so none of this applies to it.

## 8. Metrics and health

- Counter `fw_flags_evaluations_total{flag,reason}` — incremented per evaluation.
- Counter `fw_flags_eval_errors_total{flag}` — incremented when a stored value fails type/enum check.
- Counter `fw_flags_refresh_errors_total{driver}` — incremented on failed snapshot reload.
- Gauge `fw_flags_snapshot_age` — age in seconds of the active snapshot since last successful refresh.
- Informational health check `"flags"` — `UP` when loaded and fresh; `DEGRADED` (non-critical) when
  never loaded or older than `staleThreshold` (default 5 min).

## 9. Conformance vectors

`conformance/flags/evaluation.json` pins key/variant validation, the 4-step precedence order, all 7
operators (including missing-attribute fail-closed cases and SemVer edge cases), deterministic SHA-256
percentage bucketing, invalid-value fallback (`FALLBACK_ERROR`), canonical `clientIdentifier`
aliasing, and `EvaluateClientExposed` filtering. Go (`go/flags`), Java (`framework-flags`) and TypeScript
(`@seroni/flags`) execute every vector.
