# Conformance vectors

Inputs and expected outputs, as files, that the Java and the Rust implementations of the framework
both read ([Rust milestones](../docs/rust/milestones.md), section 3). They are what "the same rows,
the same ids, the same config semantics" means in practice.

## Who writes them

The **Java framework is the reference** (design decision 18). Each Java module has a vector test
that runs the Java code on every input of its files and compares the result with the committed
expected output; run with `-Dconformance.update=true` it writes the file instead:

```
(cd java && ./mvnw -q verify -Dconformance.update=true)   # rewrite every vector
git diff conformance/                                     # review, then commit
```

The Rust tests (`rust/conformance`) only compare. A Rust mismatch therefore means Rust is wrong,
or the vector exposes a Java bug, which is fixed in Java first.

To add a vector: add the input to the file (or a new file, with a Java test that fills it), run the
Java module's tests in update mode, review the output, commit both, then make the Rust test pass.

## Comparison rules

- JSON values (payloads, rows) are compared as parsed values: key order and whitespace are free,
  values exact. A JSON document carried inside a string (an event's `data`, an audit row's
  `operationData`) is parsed and compared the same way.
- Text files under `sql/` and `lua/` are compared as **exact bytes**: they are the statements and
  scripts both implementations send to the server. They have no trailing newline, because the
  statements do not.
- Generated values are pinned: vectors use fixed clocks and fixed ids. Where a value cannot be
  pinned (a random TSID the Java code generates internally), the vector says how it is checked.
- An allowed difference is recorded in the vector as `"rust": {...}` with a reason, so a
  difference is always deliberate and visible.

## Format of the newer vectors

Every vector file written from 2026-10-18 on (receivers, usecase, settings, ratelimit) opens with two
fields: `description` (the setup, the input format and how each `expect` is to be read) and `howToRun`
(what a runner in another language does with a case). Cases carry a `name`, the input, and an `expect`;
where Java's wording of an error is not part of the contract it is recorded as `messageJava` and is
not compared. A Java-only quirk the vector records is flagged in the case (`note`, `javaLiteralCase`).

## Areas

| Directory | Written by (Java test) | What |
|---|---|---|
| `tsid/` | `framework-core` `IdsConformanceTest` | TSID decoding, canonical encoding, prefixes, the millisecond layout |
| `config/` | `framework-core` `ConfigConformanceTest` | environment names, value parsing, whole scenarios (sources in order, every problem, collisions) |
| `sql/locks/` | `framework-locks-database` `LockConformanceTest` | the three lock statements, as the database driver sends them |
| `lua/locks/` | `framework-locks-redis` `LockScriptConformanceTest` | the three lock scripts, as the Redis driver loads them |
| `migrations/` | `LockConformanceTest`, `OutboxConformanceTest`, `OrdersConformanceTest` (orders-demo) | the `fw_schema_history` rows the Java runner writes for a migration set |
| `sql/outbox/` | `framework-usecase` `OutboxConformanceTest` | the outbox `INSERT` (JDBC `?` placeholders; Rust numbers them when the writer is built) |
| `outbox/` | `framework-usecase` `OutboxConformanceTest` | the rows the outbox writer stores for events, dispatch jobs and audit entries (every column, the payload text), and the dispatch-job builder's refusals; `outbox-timers.json` the scheduled and bounded jobs (durable timers, write-path contract 7a), which Go reads and Rust does not yet (no timers); `outbox-usage.json` the `USAGE` rows of metering (metering contract sections 3, 4 and 15), **copied from the platform** (its Go SDK's `pkg/fcsdk/outbox/testdata/conformance/outbox-usage.json` at `0e4ccd6d`, branch `platform/metering`), not written by Java; Go compares the payloads and the refusals that can reach it (`go/metering`, `vectors_internal_test.go`), and Java the same (`framework-metering` `UsageVectorTest`); Rust has no metering yet |
| `receivers/context.json` | `framework-flowcatalyst` `ReceiverContextConformanceTest` | the `Context` a receiver hands its handler for a delivery and the application's token (service principal, kind, causation, execution, correlation), or the answer when it runs none (flowcatalyst contract section 4b) |
| `http/spa.json` | `framework-http` `SpaConformanceTest` | the SPA fallback (static-assets contract): a fixture build, routes and options, and per request the status, headers and body hash the framework answers in process; Go's `httpfw/spa` compares |
| `auth/login-failure.json` | `framework-auth` `LoginFailureNavigationTest` | a sign-in that cannot start (sessions contract 4.1.1): per request headers, a redirect to the failure page for a browser navigation or the JSON envelope; Go compares when its sessions are built (G5b) |
| `auth/spelling.json`, `push/spelling.json` | `framework-auth` and `framework-push` `SpellingConformanceTest` | the [token spelling contract](../docs/contracts/token-spelling.md): strings that are or are not canonical base64url, and per verified value (access token, field token and DPoP proof, application nonce, sealed cookie; push ticket, stream token) its setup, the value as issued and every re-spelling and tampering with its answer; Go reads them in `go/internal/b64url`, `go/auth` and `go/push` (`spelling_test.go`). Rust has no reader (no auth or push code) |
| `auth/issued-before.json`, `push/issued-before.json` | **fixtures, not written by Java**: values the Go and the Java code issued at commit `2360d29`, before the spelling rule, never regenerated | sealed cookies (both languages), application nonces, push tickets and stream tokens that every implementation must still accept; Java and Go run them (`valuesIssuedBeforeTheRuleStillVerify`, `TestValuesIssuedBeforeTheRuleStillVerify`) |
| `field/` (`jwks.json`, `cases.json`) | **the platform's** `tools/field-fixtures` (copied, source commit in [`field/README.md`](field/README.md)); not written by Java | field access tokens and DPoP proofs (sessions contract section 15.9): each case's `accessToken`, `dpopProof`, `method`, `url`, `now` and the expected `valid` or refusal reason; Go (`TestFieldConformance`) and Java both run every case, with the application-nonce check off and the proof window at five minutes |
| `push/` (`topics.json`, `tickets.json`, `wire.json`, `replay.json`) | written by hand for the Go build (P1a), not by Java; see [`push/README.md`](push/README.md) | topics, types, data and topic rules; EdDSA tickets with a published TEST key pair; the stream's exact bytes; replay and reset with the client rule (push contract section 13); Go runs them in `go/push/vectors_test.go` |
| `partitions/bounds.json` | written by hand for the Go build, not by Java | partition names and bounds per interval (day, week, month, year) and key (id, timestamptz column or date column), id bounds of arbitrary instants, the advisory lock key (partitions contract sections 2 and 4); Go runs them in `go/partitions/bounds_test.go` |
| `i18n/cases.json` | `framework-ui` `I18nConformanceTest` | the UI kits' language mechanism (i18n contract sections 2 to 4): lookup and fallback over layered catalogs, placeholders, CLDR plural categories for en, af and zu, locale resolution, validation text; Go (`go/ui/i18n`, `conformance_test.go`) compares |
| `ui-theme/` (`values.json`, `client-themes.json`, `theme-files.json`) | written by hand for the Go build, not by Java | the design tokens (server-rendered-ui contract section 18): the strict value grammar per kind of a client's override, a client's theme as JSON with whether it is accepted and the exact stylesheet it renders, and the check of an application's theme file; Go (`go/ui/theme`, `go/ui/views`) and Java (`framework-ui` `ThemeValuesTest`, `ClientThemeTest`, `ThemeFileTest`) both compare. Rust reads none of them |
| `admin/navigation.json` | `framework-admin` `AdminConformanceTest` | `GET /api/admin/navigation` (admin contract 4.1): per held-permission set, the status (`200` or `403 FORBIDDEN`) and the section ids the caller may use, the wildcard rule included |
| `admin/config.json` | `framework-admin` `AdminConfigConformanceTest` | `GET /api/admin/config[/{key}]` (admin contract 10): declared settings and an environment in, per case the settings with state, source and value, a secret or credential-named value never shown, URLs without user info |
| `admin/platform-reads.json` | `framework-flowcatalyst` `PlatformAdminConformanceTest` | the event types and roles sections (admin contract 11): platform answers in, per case the confined, filtered, sorted, cursor-paged answer, `404` for another application's record, `502 PLATFORM_ERROR` for a refusing platform, `403` without calling the platform |
| `admin/partitions.json` | written by hand for the Go build, not by Java (Java to follow) | the partitions section (partitions contract 13, admin contract 3a): the operators-only gate per tier and permission set with the navigation, ISO durations, a status projected to the wire documents, the refusals with their codes; Go runs them in `go/partitions/partitionsadmin` (`vector_test.go`, `operators_test.go`) |
| `openapi/` | `framework-http` `OpenApiConformanceTest` (`fixture.json`), `framework-auth` `AuthOpenApiTest` (`auth.json`), orders-demo `OrdersOpenApiTest` (`orders-demo.json`) | OpenAPI documents (OpenAPI contract section 10), compared as **exact bytes**, not as parsed JSON: the fixture API covering every rule, the two session operations, and a sample application; the fixture API is described in [`openapi/README.md`](openapi/README.md) |
| `flowcatalyst/job-targets.json` | `framework-flowcatalyst` `JobTargetsConformanceTest` | the `targetUrl` the definition sync sends per scheduled job (flowcatalyst contract section 2): none declared and a handler registered is the service's own `{base}{receivers.path}/scheduled-jobs`, a path resolves against the base, an absolute URL is as declared; and the start-up refusals |
| `receivers/signature.json` | `framework-flowcatalyst` `SignatureConformanceTest` | the receiver gate (flowcatalyst contract section 4): per delivery (secret, bearer, require-signature, clock, ordered headers, body) accepted, or `401 UNAUTHENTICATED` with `details.reason`; plus the HMAC function alone |
| `receivers/dispatch.json` | `framework-flowcatalyst` `DispatchVectorConformanceTest` | `POST /fc/dispatch` for a registered handler outcome and a request: status, `FlowCatalyst-Outcome`, body, which handler ran and what it was handed (since 2026-12-10 with the envelope's `contextData`, and its malformed forms); Go and Rust compare |
| `receivers/scheduled-jobs.json` | `framework-flowcatalyst` `ScheduledJobsVectorConformanceTest` | `POST /fc/scheduled-jobs`: validation, the `202`, the firing the handler gets, the overlap lock (free, held, down, lost, none) and the completion calls the platform receives |
| `usecase/scenarios.json` | `framework-usecase` `UseCaseScenariosConformanceTest` | runner scenarios (write-path contract 3a, 4, 4a, 5) against PostgreSQL: phase trace, result (kind, code, details, status), events, audits, rows; conflicts, step codes, joined runs |
| `settings/client-settings.json`, `migrations/client-settings.json` | `framework-client-settings` `ClientSettingsConformanceTest` | per-client settings: key rules, scripted reads and writes against `fw_client_settings` with the stored rows, and the migration history row |
| `flags/evaluation.json` | written by hand for Go and Java (`flags` contract section 9) | feature flags: key and enum-variant rules, deterministic 4-step evaluation (kill switch, client override & alias, client sub-rules, global rules, all 7 operators including semver, SHA-256 percentage bucketing, invalid-value fallback, `EvaluateClientExposed`); both Go (`go/flags`) and Java (`framework-flags`) run every vector |
| `protect/` (`seal.json`, `index.json`, `keyrings.json`) | written for the Go build by a stand-alone program on the standard library, not by Java and not by `go/protect`; see [`protect/README.md`](protect/README.md) | data protection (data-protection contract sections 4, 6 and 8): with published TEST keys, the exact sealed text of a key ring, client, field, nonce and plaintext; what a stored text opens to (opened, erased, malformed) for a client and a field; the equality-index values under every key of a ring; and what a client's secret is read as (a ring with its kids, the erasure marker, or refused); Go runs them in `go/protect/vectors_test.go`, Java in `framework-protect` (`ProtectVectorsTest`) |
| `client-lifecycle/` (`transitions.json`, `gate.json`) | written by hand from the client-lifecycle contract (2026-12-04), not generated | the client lifecycle (tenant-lifecycle contract sections 5, 7, 8 and 9.3): for a registry state (or none) and the platform's answer, the next state, the failure recorded and what is started (a transition's hooks, the export, the purge timer), 34 cases; and what the gate answers a request (by the route's mark and the caller being an operator) and a delivery for each state, 12 cases. Go runs them in `go/clientlifecycle/vectors_internal_test.go`; Java is not built |
| `mail/messages.json` | **written for the Go build from the contract text** (2026-12-04, by a short script independent of `go/mail`), not by Java: mail ruling 10 has Go write the vector files and Java compare | outbound mail (mail contract sections 3 and 5): a message of a declared type and the exact batch item its `MAIL` row carries (members in the contract's order, Jackson's escaping), and every refusal of the builder with its reason; Go runs it in `go/mail/vectors_test.go`, Java in `framework-mail` `MailVectorTest`; Rust has no reader |
| `document-links/links.json` | **written for the Go build from the contract text** (2026-12-04, by a short script on the standard library, independent of `go/doclinks`), not by Java | document links (document-links contract sections 3 and 5.1): a secret's text and the SHA-256 the table stores, the link built from a base URL, a path, an id and a secret, the route's parser of the query string (one `k` of 43 canonical base64url characters; other parameters ignored) and of the id (`dl_` and a canonical TSID); Go runs it in `go/doclinks/vectors_internal_test.go`, Java in `framework-document-links` `VectorsTest`; Rust has no reader |
| `mcp/resource-uris.json` | **written by hand from the platform's function** (2026-12-04: `oauthresource.Canonical` and its test in the platform's MCP authorization work, branch `platform/mcp-auth` at `63ea40c6`), not by Java; every case was checked against a copy of that function | the canonical form of a resource URI (MCP contract section 4.4, the platform's MCP authorization specification section 2.2): a URI and its canonical form, or its refusal; the cases the framework refuses and the platform accepts (the framework takes a subset) record the platform's answer as `platform`. Go runs it in `go/mcp` (`TestTheResourceVectors`), Java in `framework-mcp` (`McpResourceTest.theResourceVectors`); Rust has no reader |
| `ratelimit/gcra.json` | `framework-http` `RateLimitConformanceTest` | GCRA decisions by the memory driver with a pinned clock, per-request policies, policy range checks, limiter names, the bounded table |
| `ratelimit/http.json` | `framework-http` `RateLimitConformanceTest` | the rate-limit middleware: the `429` envelope, `Retry-After` and `RateLimit-*` headers, failure modes, per-request policy failures, and the key resolvers (client address, `X-Forwarded-For`, header) |
| `httpclient/circuit-breaker.json` | written by hand and checked by Go (`go/httpclient` `breaker_vector_test.go`, resilience contract section 5), not by Java; Java `framework-httpclient` `CircuitBreakerVectorTest` compares | the circuit breaker: per case a policy and steps at given monotonic times (`acquire`: normal, probe or refused with the wait; `record` of success, failure or neutral: the state after it), the policy range checks, and which exchange outcomes count as failures, successes or neither |
| `measure/` (`iso4217.json`, `units.json`, `decimal.json`, `rounding.json`, `money.json`, `conversions.json`, `packaging.json`, `pricing.json`, `errors.json`) | `framework-measure` `MeasureConformanceTest`, `Iso4217DataTest` (the table is generated from the JDK by `Iso4217Generator`) | money, currency and units of measure (measure contract): the two data tables both languages embed (Go keeps byte-identical copies, `go/internal/conformance/shared-files.txt`), and the vectors: decimal parse and arithmetic, every rounding mode around the half-way points, division, money arithmetic and allocation, every unit pair of each dimension (scale 12 `HALF_EVEN`, and `toExact`), packaging, unit prices, chargeable weight, one case per error code; Go compares every result as text (`go/internal/conformance/measure_test.go`) |
