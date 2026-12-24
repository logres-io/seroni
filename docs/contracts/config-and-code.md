# Contract: service settings are configuration; things with many instances are code

Status: owner ruling 2026-10-14, **clarified the same day**. The first reading ("move all behaviour
to code", written here and built in Java in commits `3444145` to `9326692`) over-reached; the
owner's rule is narrower: *"The configs for services and things like that are all fine. It is just
don't use a config to define pollers or things that can have many instances."* This text states
that rule and the final state of every module; section 11 records what was reversed and why.

It generalises MA item 10 (rate limiters built in code, [rate-limiting contract](rate-limiting.md)
section 1) to every capability whose instances are a code fact. It amends the [core
contract](core.md) section 2 (drivers) and the configuration sections of the [locks](locks.md),
[HTTP client](http-client.md) and [secrets](secrets.md) contracts; where they disagree with this
text, this text wins. The [database and Redis](database-and-redis.md), [HTTP](http.md),
[background and metrics](background-and-metrics.md) and [FlowCatalyst](flowcatalyst.md) contracts'
configuration sections stand as written before 2026-10-14 (with section 3's notes on ranges).

Implementations: Java builds this. The Go implementation (G1) followed it on 2026-10-15 (commit
24b2be1): no driver registry, lock stores named in code, removed keys and claimed components
checked at load, ranges checked at start-up. The Rust implementation (R1, parked) still reads driver
names for locks, secrets and HTTP clients from configuration; it follows this contract when it is
resumed (the conformance vectors are unchanged by it, section 6).

*Amended 2026-12-22 ([`.env` files](env-files.md)): configuration is given by the environment and, on a
developer's machine, `.env` files instead of YAML; database and Redis instances are named in code
(sections 2.1, 3.2 and 3.3); `database.default` and `redis.default` are removed keys.*

## 1. The rule

**Configuration** (files, environment variables, `secrets.local.yaml`, later the platform's store)
holds the settings of a **service** or of a **connection**:

- the settings of a singleton service of the application: the shutdown drain, health-check timeout
  and criticality, the metrics driver, the HTTP server's limits and timeouts, the FlowCatalyst
  module's switches, timeouts and receiver settings;
- connection instances and their settings: database and Redis instances (URL, user, password, pool
  sizing, timeouts, whether migrations run), the platform's address, the application's code on
  the platform, the application's own public URLs;
- secrets: passwords, tokens, client secrets, keys (`Secret`).

**Code** defines the things an application can have **many of**, each with its own policy, and
the policy objects they carry:

- rate limiters (MA item 10), background loops and pollers;
- lock stores, secret stores, named HTTP clients, each with the driver (or strategy) that backs it
  and its policy: retry, authentication strategy, cache policy, timeouts and size limits of one
  client;
- which driver backs such a thing (there is no `driver:` key anywhere).

**The decision test.** *Could an application want several of these, with different values?* Then
it is code: each one is named and built where it is used, with its policy as a typed value.
*Is it one setting of the service, or of a connection?* Then it is configuration: declared once,
with a default and a checked range, varied per deployment. A deployment varies service settings,
connections and secrets; the set of limiters, stores, clients and loops, and their policies, is
the same in every deployment.

## 2. How the code-defined things are given

- **Builders and registries that name instances.** `Locks.builder().store(name, ...)` and
  `SecretResolver.builder(boot).store(name, ...)` build lock and secret store registries; named
  HTTP clients are registered programmatically on the client registry
  (`ServiceClients.register(ServiceOptions)` in Java, `clients.Register` in Go, `clients.register`
  in TypeScript and Rust); rate limiters are built with `MemoryRateLimiter.create` /
  `RedisRateLimiter.create`. Names match `[a-z][a-z0-9-]*`; a name given twice is
  `IllegalArgumentException` (or error). For stores, with exactly one it is the default; with
  several, `defaultStore` must name one (otherwise `build()` throws). The registries (`Locks`,
  `SecretResolver`, `ServiceClients`) keep their lookup API.
- **Policy objects are records** with a `defaults()` factory and `withX(...)` copies whose compact
  constructor validates every value (`IllegalArgumentException` naming the field and the range):
  `ServiceOptions`, `RetryPolicy`, `CircuitBreakerPolicy`, `CachePolicy`, and the store factories
  (`DatabaseLockStores`, `RedisLockStores`, `SecretStores`).
- **Driver choice is the factory.** `LockStores.memory()`, `DatabaseLockStores.database()`,
  `RedisLockStores.redis(connection, prefix)`, `SecretStores.env(prefix)`, `SecretStores.file(dir)`.
- **No container.** The module and lifecycle mechanism is unchanged (`AppBuilder`, modules,
  `Setting`, providers, `Lookup`). There is no declarative wiring, no scanning and no
  YAML-declared instance of a code-defined thing.
- **Service settings have one way in: configuration.** The modules of section 3 that read
  configuration have no options record and no code override of those settings (an application
  that wants a different value per test or per deployment sets the key). Where a test of the
  framework needs a value, it sets the key.

### 2.1 Named instances without drivers (core contract section 2, amended)

- `Drivers`, `DriverFactory` and `AppBuilder.drivers()` are removed. A capability whose instances
  are connections in configuration (database, Redis) builds every instance under
  `<section>.instances` with **one** factory: `Instances.build(capability, section, lookup,
  InstanceFactory<T>)`, where the factory receives the instance name, its section, the lookup and
  the instances already built. The other rules of core section 2 hold: unread keys in an instance
  section fail start-up as unknown, `<section>.default` names the default instance, an instance
  cannot be created from environment variables alone. A `driver` key in such a section is a
  removed key (section 8).
- A capability whose instances are a code fact (lock stores, secret stores, HTTP clients) names
  them in its module's builder (section 2).

## 3. Module by module (final state)

"Config" lists every key the module reads, with its default and the range checked at start-up
(a value out of range is a start-up problem naming the key). "Code" lists what is given in code.

### 3.1 core (`app.*`, claimed)

| Config | Default | Checked |
|---|---|---|
| `app.shutdown.drain` | `10s` | a duration |
| `app.health.timeout` | `2s` | a duration |
| `app.health.critical`, `app.health.informational` | empty | string lists; a name in both fails (problem on `app.health.informational`); a name matching no check after every `started` hook is a WARN |
| `app.metrics.driver` | `memory` | `memory` or `noop` |
| `app.metrics.max-series` | `1000` | 1 to 100 000 |
| `app.log.level` (Go and TypeScript) | `info` | `debug`, `info`, `warn`, `error` |
| `app.log.format` (Go and TypeScript) | `json` | `json` or `text`; `text` fails unless `APP_ENV` is `local` or `test` |
| `object-stores.*` (Go, Java and TypeScript; module `object-stores`) | see the [object stores contract](object-stores.md) section 13.5 | `object-stores.signed-urls.key` (secret; `<kid>:<base64url of 32 to 64 bytes>`, the current key first, then the previous one; without it a random key per process), `object-stores.signed-urls.public-base-url` (default `auth.public-base-url`), `object-stores.signed-urls.path` (default `/object-stores`), `object-stores.uploads.max-age` (default `24h`), `object-stores.uploads.cleanup-interval` (default `1h`). Which stores exist, their drivers, buckets, prefixes and limits stay code |
| `longrun.*` (Go, Java and TypeScript; module `longrun`) | see the [long-running operations contract](long-running-operations.md) section 13 | `longrun.delivery-budget` (default `10s`), `longrun.retry-backoff` (`5s`), `longrun.progress-interval` (`1s`), `longrun.max-checkpoint-bytes` (`65536`), `longrun.max-result-bytes` (`65536`), `longrun.dispatch-pool-id`, `longrun.repair-interval` (`1h`; `0s` turns the repair loop off), `longrun.repair-grace` (`10m`). The kinds with their types, limits (active runs per client, time limit, step attempts) and step functions, the routes' base path, the read-all and cancel-all permissions, the table's retention, the push rules, the locks the repair loop runs behind and whether the module delivers the runs' jobs itself (`longrun.WithLocalDelivery`, `APP_ENV` `local` or `test` only; code so that no configuration can turn it on) are code |
| `mcp.*` (Go, Java and TypeScript; module `mcp`) | see the [MCP contract](mcp.md) section 7 | `mcp.enabled` (default `false`), `mcp.path`, `mcp.public-url`, `mcp.authorization-server`, `mcp.allowed-origins`, `mcp.max-result-bytes`. The tools, the instructions, the version and the limit are code |
| `tracing.*` (Go, Java and TypeScript; the core claims `tracing` too) | see the [tracing contract](tracing.md) sections 6.4, 7 and 8 | `tracing.exporter` is `none`, `otlp` or `log`; `tracing.database` (default `true`) is a boolean, read by the database module in both languages (false: no statement spans; the `fw_db_*` metrics stay) |

Code: nothing is required. The metrics driver is a singleton service setting, so it is configuration.
Optional, in Go: a logger (`fw.WithLogger`, which the two log settings then do not apply to), a trace
exporter that is not the framework's own (`fw.WithTraceExporter`), the running version
(`fw.WithVersion`).

### 3.2 database (`database.instances.<n>`, connection instances)

| Config | Default | Checked |
|---|---|---|
| `database.default` | the only instance | names a configured instance |
| `url`, `username`, `password` (secret) | `url` required, `username` empty | |
| `pool.max` | `10` | 1 to 1000 |
| `pool.min-idle` | `1` | 0 to `pool.max` |
| `pool.connect-timeout` | `5s` | 250 ms to 5 min |
| `pool.login-timeout` | `10s` | 1 s to 5 min, whole seconds (the driver's limit for one connection attempt; [database](database-and-redis.md), 1.1) |
| `migrate` | `true` | a boolean; only the default instance's value is used (migrations run there) |

Code: nothing. `driver` is removed (PostgreSQL is the only database). *Change from before
2026-10-14:* the pool keys were not range-checked and a connect timeout under 250 ms was raised
silently; they are now checked at start-up (the ranges the over-reach introduced, kept because a
silent correction is worse than a start-up problem).

### 3.3 Redis (`redis.instances.<n>`, connection instances)

| Config | Default | Checked |
|---|---|---|
| `redis.default` | the only instance | names a configured instance |
| `url`, `password` (secret) | `url` required | `redis://` or `rediss://` |
| `timeout` | `2s` | more than 0, at most 5 min |
| `pool.max` | `16` | 1 to 1000 |

Code: nothing. `driver` is removed. *Change from before 2026-10-14:* `timeout` and `pool.max` are
range-checked (as in 3.2).

### 3.4 HTTP server (`http.*`, claimed)

| Config | Default | Checked |
|---|---|---|
| `http.host` | `0.0.0.0` | |
| `http.port` | `8080` | 0 to 65 535 |
| `http.max-body-bytes` | `5242880` (5 MiB) | not negative |
| `http.request-timeout` | `30s` | a duration |
| `http.shutdown-grace` | `app.shutdown.drain` | a duration |
| `http.metrics.enabled` | `false` | a boolean |
| `http.metrics.path` | `/metrics` | literal segments |
| `http.metrics.bearer-token` | none (secret) | |
| `http.profiling.enabled` (Go only) | `false` | a boolean; [tracing contract](tracing.md) section 10 |
| `http.profiling.bearer-token` (Go only) | none (secret) | required when profiling is enabled |

Code: nothing (`new JettyHttpModule()`).

### 3.5 Logres integration module (`logres.*`, claimed; legacy `flowcatalyst.*`)

*Amended 2026-12-17 (owner ruling):* the module's settings are `logres.<rest>`. Each has the
spelling `flowcatalyst.<rest>` as its **legacy key** (section 8a): that spelling is **still read**,
in files and in the environment (`FLOWCATALYST_<REST>` beside `LOGRES_<REST>`), with one deprecation
warning per setting at start-up. `<rest>` is unchanged. The module claims the component `logres`
and the legacy component `flowcatalyst` (section 5, 8a item 9), so a misspelt key under either fails
start-up. The legacy keys are removed only in a major version. **What does not change:** the module
id `flowcatalyst` (a key of `fw_schema_history`), the tables, the `/fc` default of the receiver path,
the health check name `flowcatalyst`, wire formats and header names. Where the text below, or a
contract that says `flowcatalyst.<key>` for one of these settings, was written before that date, read
`logres.<key>`.

Every key of the [integration module contract](flowcatalyst.md) sections 1 and 4 is configuration,
with the defaults and checks it gives: `enabled` (`true`), `base-url`, `application`, `client-id`,
`client-secret` (secret), `timeout` (`30s`, positive), `subscription-target-base-url`,
`sync.on-boot` (`false`), `outbox.stale-after` (`5m`, positive), and under `receivers`: `enabled`
(`true`), `path` (`/fc`, literal segments), `require-signature` (`true`), `signing-secret`,
`bearer-token`, `dispatch.signing-secret`, `dispatch.bearer-token`,
`scheduled-jobs.signing-secret`, `scheduled-jobs.bearer-token` (secrets), `dispatch-timeout`
(`25s`, positive), `job-timeout` (`10m`, positive), `job-lock-lease` (`10m`, 1 s to 24 h),
`completion-retry-delay` (`1s`, 0 to 1 min), `once-retention` (`30d`, positive),
`once-purge-interval` (`1h`, positive). The full list with types and defaults is the `keys` of
[`conformance/config/logres-keys.json`](../../conformance/config/logres-keys.json); a language's
module declares exactly those settings (every `flowcatalyst.*` setting of the module, wherever the
language declares it) and its tests compare.

Text an operator reads (a setting's description, a problem message, a log line) says "Logres" and
names the `logres.*` key.

Code: nothing (`new FlowCatalystModule()` in Java; the package and class names do not change).
Read the timeout as any setting, `config.get(FlowCatalystModule.TIMEOUT)` (the over-reach's
`PlatformClient.timeout()` is removed with it).

### 3.6 Sessions and login (`auth.*`, claimed)

Already code-first (M4c); configuration holds `auth.issuer`, `auth.client-id`,
`auth.client-secret`, `auth.public-base-url`, `auth.cookie-keys`. The module claims its component
(section 5).

### 3.7 locks (code; no `locks` configuration)

| Code | Notes |
|---|---|
| `LocksModule.builder().store(n, LockStores.memory())` | one process only |
| `.store(n, DatabaseLockStores.database())` / `database(instance)` | framework-locks-database; `LocksDatabaseModule` is still listed, for the `fw_lock` migration, and the store checks `fw_lock` exists on its instance at start-up |
| `.store(n, RedisLockStores.redis())` / `redis(connection)` / `redis(connection, prefix)` | prefix default `fw:lock:`, not blank, at most 100 characters |
| `.defaultStore(n)` | required with several stores |

`LocksRedisModule` is removed. A store factory is a `LockStoreFactory` (`create(name, lookup)`).
The database and Redis instances a store uses are configuration (3.2, 3.3).

### 3.8 secrets (code; no `secrets` configuration)

| Code | Notes |
|---|---|
| `SecretsModule.builder().store(n, SecretStores.env(prefix))` | |
| `.store(n, SecretStores.file(Path).withMaxBytes(int))` | absolute path (checked at once), a directory (checked at start-up); 1 B to 1 MiB, default 65 536 |
| `SecretStores.platform()` | still fails start-up: the platform has no endpoint |
| `.withCache(CachePolicy.of(ttl, maxEntries))` | ttl 0 (no cache; also `CachePolicy.none()`) to 24 h, entries 1 to 1 000 000; `CachePolicy.defaults()` is 5 min, 10 000 |
| `.defaultStore(n)` | required with several stores |

A deployment-specific directory or prefix is an application setting read by the store factory
(`SecretStoreFactory` receives the lookup, section 4).

### 3.9 HTTP clients (code; no `http-clients` configuration; engine settings remain configuration)

*Amended 2026-12-16:* named HTTP clients are registered purely programmatically —
`ServiceClients.register(ServiceOptions)` in Java, `clients.Register` in Go, `clients.register` in
TypeScript and Rust — with deployment-specific base URLs and credentials coming from normal
application-declared settings (section 4). The entire `http-clients` YAML section (`http-clients.*`,
including `http-clients.default` and `http-clients.instances.*`) is removed and fails start-up as a
removed key (section 8). In Java, `HttpClientOptions` and `ClientAuth` are removed; callers build
`ServiceOptions` directly with `Auth`, `RetryPolicy` and `CircuitBreakerPolicy`.

| Code | Notes |
|---|---|
| `ServiceClients.register(ServiceOptions)` (Java) / `clients.Register` (Go) / `clients.register` (TS/Rust) | registers a named client with its base URL, timeouts, size limit, retry policy, `Auth` and circuit breaker; `replace`, `unregister` and `registerScoped` work on every registered client |

The singleton engine every named client shares remains configuration (owner ruling, 2026-10-14,
after the decision test of section 1): `http-client.max-connections-per-host` (default 50, 1 to
1000, environment variable `HTTP_CLIENT_MAX_CONNECTIONS_PER_HOST`) and, in Java,
`http-client.event-loops` (default 2, 1 to 64, `HTTP_CLIENT_EVENT_LOOPS`), declared by
`ServiceClients.declare(app)` as `EVENT_LOOPS` and `MAX_CONNECTIONS_PER_HOST` under the claimed
`http-client` component. A value out of range fails start-up naming the key and where it came from.

### 3.10 Rate limiting, background loops, use cases

Rate limiters are code (MA item 10); the old `rate-limits` section fails start-up (section 8).
Background loops are code (`Background`, `LoopOptions`). Use cases, the outbox writer,
`ContextIdsModule` and the database session store have no settings.

## 4. Making a code-defined thing differ per deployment

An application that wants, for example, a different prefix for its secret store per deployment
declares **its own** setting in its own component and reads it where the thing is built:

- store factories (`LockStoreFactory`, `SecretStoreFactory`) receive the `Boot` / lookup and can
  read `Config`;
- named HTTP clients are registered during boot (`ServiceClients.register` in Java,
  `clients.Register` in Go, `clients.register` in TS/Rust), reading their base URL, credentials and
  any deployment-specific options from application-declared settings on `config`;
- a rate limiter or a background loop is built during boot, where `config` is available.

The application's key must not be in a component the framework claims (section 5); choose your
own component (`orders.*`). Service settings (section 3.1 to 3.6) need none of this: they are
configuration already.

## 5. Removed keys fail start-up; framework components are closed

**Removed keys.** Every key listed in section 8 is a **removed key**. Start-up fails in
configuration loading (core contract step 2), before any service is built, when one is given:

- in a file (`application.yaml`, `application-{env}.yaml`, `secrets.local.yaml` when it is read):
  a key fails when its leading segments match a removed pattern, `*` matching one segment (so the
  pattern `locks` matches every key under `locks`);
- in the environment: the variable derived from a removed pattern (core contract section 4) is
  looked up by its exact name; a `*` is replaced by each instance name found at that position in
  the files. The environment is still never scanned.

The problem names the key, its source and where the thing is defined now:
`locks.default (config/application.yaml): moved to code: Locks.builder().defaultStore(name) (see /framework/core/config/#migrating-older-configuration)`.
One problem per offending key. A key that some module **declares** is never a removed key. The
list is the framework's, applied whatever modules are listed, so a leftover key of a module the
application no longer lists still fails.

**Claimed components.** A module may claim a component during declaration
(`Declarer.claimComponent(name)`): every key under it in a file must then be declared (by any
module) or is a removed key; any other key, a misspelt one included, fails start-up as unknown,
listing the declared keys of that component. Two modules claiming one component fail start-up.
The framework claims `app` (core), `http` (`Http`), `http-client` (`ServiceClients`, for the
singleton engine settings, section 3.9), `locks` (`Locks`), `secrets` (`SecretResolver`),
`logres` (the integration module, which also claims the legacy component `flowcatalyst`, section 8a) and `auth` (`Auth`). `database`
and `redis` are not claimed: their instance sections are checked by `Instances.build` (unread keys
fail as unknown). Environment variables are not checked for unknown keys (they cannot be listed
without scanning).

## 6. What does not change

- Sources, precedence, environment variable names, value formats, secrets handling, the
  two-keys-one-variable check, the platform addressing rules (core contract section 4).
- The `conformance/config` vector. It exercises the loader alone
  (`Config.load(directory, env, declarations)`), which applies neither the removed keys nor the
  claims. The application builder applies both through `Config.load(directory, env, declarations,
  rules)` after the same loading. A vector for the two checks is to be added together with the Go
  port of this contract.
- Health check names, metric names and their help texts, routes.

## 7. Migration

From a configuration written before 2026-10-14:

1. Delete the `locks`, `secrets` and `rate-limits` sections; name the stores in code
   (`LocksModule.builder()`, `SecretsModule.builder()`, section 3.7, 3.8) and drop
   `LocksRedisModule`.
2. Delete the `http-clients` section; declare normal application settings (e.g.
   `<app>.<service>.base-url` and credentials) and register each client in code via
   `ServiceClients.register(ServiceOptions)` (Java), `clients.Register` (Go) or `clients.register`
   (TS/Rust) (section 3.9). `http-client.max-connections-per-host` and (Java)
   `http-client.event-loops` stay configuration, unchanged.
3. Delete `driver` from database and Redis instances.
4. Everything else stays as it was.

From the over-reach state (an application already migrated to the first reading): replace
`App.builder().shutdownDrain`, `.health(HealthPolicy)`, `.metrics(MetricsOptions)`,
`new JettyHttpModule(HttpOptions)`, `DatabaseModule.builder()`, `RedisModule.builder()` and
`new FlowCatalystModule(FlowCatalystOptions)` by the keys of section 3, and use the no-argument
constructors. Start-up names every removed key that is still given; the compiler names every
removed type.

The guide page `migrating-config-to-code.md` gives the before and after for each moved key.

## 8. The removed keys

Patterns; `*` is one segment (an instance or client name).

| Pattern | Defined in code by |
|---|---|
| `database.instances.*.driver`, `redis.instances.*.driver` | nothing: one driver each |
| `locks` (and `locks.default`, `locks.instances.*.driver`, `.database`, `.connection`, `.prefix`) | `Locks.builder()` with `Locks.memory(boot)`, `DatabaseLockStores.store(..)`, `RedisLockStores.store(..)` |
| `secrets` (and `secrets.default`, `secrets.instances.*.driver`, `.directory`, `.prefix`, `.max-bytes`, `.cache-ttl`, `.cache-max`) | `SecretResolver.builder(boot)` with `SecretStores`, `CachePolicy` |
| `http-clients` (and `http-clients.default`, `http-clients.instances.*`) | `ServiceClients.register(ServiceOptions)` (Java) / `clients.Register` (Go) / `clients.register` (TS/Rust) with app-declared settings for URL and credentials |
| `rate-limits` (and `rate-limits.default`, `rate-limits.instances.*.driver`, `.limit`, `.period`, `.burst`, `.max-keys`, `.connection`, `.prefix`) | `MemoryRateLimiter.create`, `RedisRateLimiter.create` (MA item 10) |

No key under `app`, `http`, `logres`, `flowcatalyst`, `database.instances.*` (other than `driver`) or
`redis.instances.*` (other than `driver`) is removed.

## 8a. Legacy keys: a setting read under an older spelling (owner ruling 2026-12-17)

A module renames a setting without breaking a deployment by declaring the old key as a **legacy
key** of the setting. This is a feature of core configuration: core knows nothing about which module
uses it. Its first user is the integration module (section 3.5: `flowcatalyst.*` became `logres.*`).
Vector: [`conformance/config/logres-keys.json`](../../conformance/config/logres-keys.json).

**Declaration.**

1. A declared setting has one **canonical key** and zero or more **legacy keys**. A legacy key has
   the grammar of a key (core contract section 4). The setting's type, default, range check,
   `required` and secrecy apply to a value found under any of its spellings.
2. It is a programming error, found at start-up (reported like a key declared twice, naming both
   modules when they differ), when a legacy key is the canonical key or
   a legacy key of any setting (the same setting included), or when its environment variable (item 5)
   is the environment variable of the canonical key of any setting or of another legacy key.
3. Core never uses a legacy key as a key: reading a setting by its handle, `Config.get`, the
   settings report and the generated reference all use the canonical key. Declaring a legacy key
   does not make it a removed key (section 5): a key that some module declares, in either
   spelling, is never one.

**Resolution.** The sources are those of the core contract section 4, in the same order. Each
source is read **on its own** (every file layer on its own, and the environment):

4. In one source, a value given under a legacy key is the value of the canonical key **in that
   source**. After that the normal precedence between sources applies, unchanged. So an
   environment variable in the legacy spelling still beats a file that uses the canonical
   spelling (a deployed override keeps working), and a canonical key in a later file layer beats a
   legacy key in an earlier one, exactly as if every source had used one spelling.
5. The environment variable of a legacy key is derived from the legacy key by the rule of the core
   contract section 4 (upper-cased, `.` and `-` to `_`): `logres.base-url` is read from
   `LOGRES_BASE_URL`, and its legacy key `flowcatalyst.base-url` from `FLOWCATALYST_BASE_URL`.
   Environment variables are still looked up by exact name, never scanned.
6. **A source that gives two spellings of one setting (the canonical key and a legacy key, or two legacy keys) is a start-up problem**: never guess which
   one is meant, and not even when the two values are equal. A spelling counts as given when its
   value is not null (a null or empty mapping counts as absent, as for any key); in the
   environment, when the variable is set (empty included). The problem names the canonical key,
   the legacy key (or keys) and the source, is reported with the other configuration problems (all at once),
   and start-up fails.
   A parse or range failure of a value found under a legacy key is reported under the canonical
   key, with the source as the legacy spelling gives it (item 8).
7. **Warning.** A legacy spelling that is used produces **one warning per setting** at start-up,
   however many sources use it: it is **used** when any source gives the setting under a legacy
   key, even when a higher-precedence source then overrides the value (a stale spelling is still
   stale). It is written through the framework's normal logger at `WARN`, once configuration has
   loaded and before any module is built, with these fields (the wording is not part of the
   contract): the legacy key, the canonical key, and the source, **never the value**. The source
   is the highest-precedence source that gave the legacy spelling. When a setting has several
   legacy keys in use, it is one warning for the setting naming the legacy key of that source.
   A warning does not fail start-up. A start-up that fails writes no warnings.
8. **Source text.** Where a source is named (the warning, a problem, the settings report), a value
   or a problem found under a legacy key names the source as usual and adds the legacy key:
   `<source> (legacy key flowcatalyst.base-url)`. In the vector the source of a warning is the
   file's name (`application.yaml`) or `environment`, see the vector.

**Components.**

9. A module that claims a component (section 5) may also **claim a legacy component**. Under a legacy
   component the closed-component rule of section 5 applies with **the legacy keys as the declared
   set**: a key under it in a file that is not the legacy key of a declared setting (and is not a
   removed key) fails start-up as unknown, naming the legacy keys that are read. So with the
   integration module `flowcatalyst.nonsense: 1` is refused, and so is `logres.nonsense: 1`. A
   legacy component is claimed at most once and may not be a claimed component; claiming it twice,
   or claiming one that is claimed, fails start-up (as section 5 for a component). A legacy key
   that is not under a claimed legacy component is allowed, and is read like any legacy key.
10. A file that has only an empty mapping at the legacy component (`flowcatalyst:` with nothing
   under it) is not reported, as for any claimed component.

**Reporting.** Everything that lists settings for an operator shows the canonical key, and shows
each legacy key as **also read as**:

11. The settings report of a loaded configuration (Go `SettingStatuses`, the admin configuration
   page): each entry lists its legacy keys, and when the value came from a legacy spelling its
   source says so (item 8) and a flag says it (`fromLegacyKey`).
12. The configuration reference and the declaration commands (`config-schema`, its `--json`
   form): each setting lists its legacy keys and their environment variables (Go: `legacyKeys` and
   `legacyEnvs`, arrays, absent when there are none; the text table adds a last column `ALSO READ
   AS` only when some setting has one).
13. A secret setting's legacy spelling is a secret too: the value is masked wherever the canonical
   one is, in the settings report, in a problem message and in a warning (which never names a value).

**Removal.** Legacy keys are removed only in a **major version** of the framework. A removal turns
the key into an ordinary unknown key (or a removed key, section 8, if a pointer is wanted).

**Tests (this section).** Per language: the declaration errors of item 2; every item of Resolution
(canonical only, legacy only, both in one source, legacy environment over canonical file,
canonical environment over legacy file, later file layer over earlier, both in the environment);
one warning per setting however many sources; no warning when nothing is legacy; the component
claim (unknown key under the canonical and under the legacy component); a secret's legacy spelling
masked; and the vector.

## 9. Tests

Per configuration module: every default; every range bound (just inside starts, just outside
fails naming the key); the environment variable of each key; a misspelt key under a claimed
component fails; the keys of section 3.1 to 3.5 given in a file and in the environment no longer
fail as removed. Per code-defined thing: the defaults, every range bound of its records, a
non-default value changing behaviour, each removed key of section 8 failing in a file and in the
environment with its message.

## 10. As built (Java)

- Key rules: `Config.load(directory, env, declarations, KeyRules)`; `KeyRules.framework(claims)` is
  the framework's removed keys (`KeyRules.frameworkRemovedKeys()`, one list in `framework-core`)
  plus the modules' `ComponentClaim`s; `RemovedKey(pattern, module, movedTo)`. The three-argument
  loader applies no rules. An empty mapping (`app:` with nothing under it) above a declared key is
  not reported.
- `LockStoreFactory`, `LockStores`, `DatabaseLockStores`, `RedisLockStores`; `LocksModule` and
  `SecretsModule` are builder-only.
- `SecretStores.env`, `file`, `platform` return the records `SecretStores.EnvStore`, `FileStore`,
  `PlatformStore` (each a `SecretStoreFactory` with `withCache`, `FileStore.withMaxBytes`);
  `CachePolicy.defaults()`, `of`, `none()`.
- `HttpClientOptions`, `ClientAuth` (sealed: `None`, `Bearer`, `Basic`, `Header`,
  `ClientCredentialsGrant`), `HttpClientModule.builder()`. The credential keys are not declared as
  settings, because with the `Function<Config, HttpClientOptions>` form the strategy is known only
  once configuration is loaded; the module reads the section like an instance section instead.
- `Instances.build(capability, section, lookup, InstanceFactory)`; `Drivers`, `DriverFactory`,
  `AppBuilder.drivers()` removed.
- The reversal (section 11): `cab9acb` (core), `47e8411` (http), `e57a790` (database, Redis), then
  the FlowCatalyst module with this text's final pass. Each module declares its keys again with
  the old names and defaults; `app`, `http` and `flowcatalyst` stay claimed, now with keys declared,
  so a misspelt key fails start-up listing the module's keys. The database and Redis range checks
  are start-up problems raised by the instance factory, before any connection opens, one problem
  per wrong value.
- Not done: the conformance vector for the key rules (section 6); the Rust port. Go's checks are
  table tests (`config` and `fw`) until the Java side writes the vector.

## 11. The reversal (2026-10-14)

The first reading of the ruling moved **every** behavioural key to code: the core's drain, health
policy and metrics driver (`HealthPolicy`, `MetricsOptions`, `AppBuilder.shutdownDrain`,
`.health`, `.metrics`), the HTTP server's limits (`HttpOptions`), database and Redis pools and
`migrate` (`DatabasePool`, `RedisPool`, `DatabaseModule.builder()`, `RedisModule.builder()`) and
the FlowCatalyst module's switches, timeouts and receiver settings (`FlowCatalystOptions`,
`ReceiverOptions`, `PlatformClient.timeout()`), each with a `Function<Config, T>` form so a deployment could still tune them
through an application setting. That was the tell: a service setting that every deployment may
need to vary had become an application-declared setting passed through code, two ways to do one
thing, while the owner's concern was only things that can have many instances (pollers, limiters,
stores, clients), whose number and policies are a fact of the code.

Reversed: those records, builders and overloads are removed, and the keys are configuration
again, with their pre-2026-10-14 names, defaults and environment variables (section 3.1 to 3.5).
Kept: lock stores, secret stores and HTTP clients named in code with their policies, rate
limiters in code, the driver registry's removal, the removed-key check (with the shorter list of
section 8) and claimed components (now with the restored keys declared, so a misspelt key under
`app`, `http` or `flowcatalyst` fails).

The HTTP client engine settings (`http-client.event-loops`, `http-client.max-connections-per-host`)
were moved to the module's builder in the first reading and, by the owner's ruling the same day,
are configuration again: one setting each of a single engine, not a thing with many instances.
They are not removed keys (section 8). Pool range checks on database and Redis stay as they are.
