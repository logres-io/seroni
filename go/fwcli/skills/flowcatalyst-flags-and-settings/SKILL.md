---
name: flowcatalyst-flags-and-settings
description: Use when adding a value that changes how an application built on the FlowCatalyst framework behaves, and deciding where it belongs; the choices are a feature flag, kill switch or gradual rollout (Go `flags`, Java `seroni-core` `Flags`, Rust `seroni-flags` `Flags`, TypeScript `@seroni/flags` `Flags`), a per-client business setting (Go `clientsettings`, Java `seroni-data` `ClientSettingsStore`, Rust `seroni-client-settings` `ClientSetting`, TypeScript `@seroni/client-settings` `ClientSetting`), a configuration setting or application secret (Go `config`, Java `seroni-core`, Rust `seroni-core`, TypeScript `@seroni/core`), or a client's credential (Go `secrets`, Java `seroni-core`, Rust `seroni-secrets` `SecretsResolver`, TypeScript `@seroni/secrets`). Covers which one to use and the rules of each.
---

# Flags, client settings, configuration and secrets

A value that changes behaviour has exactly one right place, and the place follows from who changes
it, when, and for whom. Choose from the table before you write anything; a value in the wrong place
is hard to move once deployments or clients depend on it.

Pages: <https://docs.logres.io/framework/core/feature-flags/>,
<https://docs.logres.io/framework/core/client-settings/>,
<https://docs.logres.io/framework/core/config/>,
<https://docs.logres.io/framework/core/secrets/>.

## Which one

| The value | Belongs in | Changed |
|---|---|---|
| The same for every client, different per deployment: a URL, a pool size, a timeout, a port | configuration | at start-up, by a restart |
| A credential of the application: a database password, a client secret, a signing key | configuration, as a setting of type secret, from the environment | at start-up, never in the repository |
| A business parameter of one client: SLA minutes, a time zone, a retention period, a mapping | a client setting | while running, by a use case |
| A credential of one client's system: its SFTP password, its API key | a per-client secret; the application stores only its reference | in the secret store, by an operator |
| A capability switched at run time: a release gate, a kill switch, a gradual rollout, a pilot, or a small closed set of variants of one behaviour | a feature flag, `BOOL` or closed `ENUM` | while running, by an operator |
| Who may do something | a permission, checked in the use case's authorize phase | never a flag |

A value that is not on or off, or one of a few named variants, is not a flag. A flag that could
hold any value becomes a configuration store nobody reviews, so there are no string, number or JSON
flags, and you do not add one.

## Before you start

1. Find how the application already declares its flags, settings and configuration, and copy that.
2. Choose the default as the safe value. A flag's code default is what runs while the flag store
   cannot be reached; a client setting's default is what every client has until it sets one.
3. Choose the key and keep it. Renaming a flag key or a setting key leaves the stored values behind.

## Feature flags

Feature flags and client settings are built in Go, Java, Rust and TypeScript.

| Step | Go | Java | Rust (`seroni-flags`) | TypeScript (`@seroni/flags`) |
|---|---|---|---|---|
| declare | `flags.Bool(key, default)`, `flags.Enum(key, default, allowed...)` | `BoolFlag.of(key, default)`, `EnumFlag.ofEnum(...)` | `FlagDefinition::bool_flag`, `FlagDefinition::enum_flag` | `defineBoolFlag(key, default, opts)`, `defineEnumFlag(key, allowed, default, opts)` (each a `Result`) |
| register | `flags.Declare(app, defs...)`, `flags.Build` with `WithDriver` | `Flags.declare(app).flag(...)`, `Flags.build(boot, decl, driver)` | `Flags` backed by `FlagStore` (`PostgresFlagStore`, `RedisFlagStore`, `MemoryFlagStore`) | `createFlagsModule(...)`, `buildFlags(...)` with a `driver` (`postgresFlagsDriver`, `redisFlagsDriver`, `platformFlags`) |
| evaluate | `appFlags.Enabled(cx, flag)`, `flags.Variant(appFlags, cx, flag)` | `appFlags.enabled(ctx, flag)`, `appFlags.variant(ctx, flag)` | `flags.is_enabled(key, cx)`, `flags.evaluate(key, &eval_ctx)` | `flags.enabled(ctx, flag)`, `flags.variant(ctx, flag)` |
| attributes | `flags.FromContext(cx).WithAttr(k, v)`, `EvalBool`/`EvalEnum` | `EvalContext.from(ctx).withAttr(k, v)`, `evalBool`/`evalEnum` | `EvalContext` passed to `Flags::evaluate` | `withAttr(evalContextFromContext(ctx), k, v)`, `evalBool` / `evalEnum` |
| test | `flags.NewFakeFlags(defs...)`, then `Refresh` | `FakeFlags` with `Flags.memory(fake)`, then `refresh()` | `MemoryFlagStore::with_snapshot` | `createFakeFlags(defs)` (a `MemoryFlagStore`), then `refresh()` |

Two Go flags from the framework's tests, one for operators and one client-managed:

```go
flagSamples := flags.Bool("samples.enabled", false).
	Description("Enable sample generator").
	Lifecycle(flags.LifecyclePermanent).
	Governance(flags.GovernanceOperatorsOnly)
flagHaulLink := flags.Bool("haul-link.auto-dispatch", false).
	Governance(flags.GovernanceClientManaged)
```

- **Evaluate from the `Context` you were given**, in a request, a receiver and a loop alike. There
  is no current request to read (no thread-local, no `context.Value`), and a loop that works per
  client evaluates per client.
- **Build the `EvalContext` with what the rules need.** The short forms carry no roles and no
  attributes, and a rule on an attribute the context lacks never matches.
- **Pin a flag on a long-running aggregate.** Evaluate once when the workflow starts, store the
  value on the aggregate and read the stored value at every later step: a toggle half-way would
  otherwise plan half of a delivery one way and half the other. A workflow run pins a flag itself
  (`workflow.PinBoolFlag` in `Start`; skill `flowcatalyst-workflow`).
- **Never bypass a permission with a flag.** Check the permission first; the flag only decides
  whether the capability is active for that client.
- **Keep governance operators-only**, the default (`Governance::OperatorsOnly`). `CLIENT_MANAGED` is
  for a flag a client's own administrator should switch for their client. `{app}:admin:flags:manage`
  is for operators: start-up and sync refuse a client-managed role granting it (including via
  wildcards). Give client administrators `view` and `manage-client` only.
- **Flag changes are audited** by the database driver when the application has the outbox (TypeScript: pass
  `application` to `postgresFlagsDriver`), and logged with every driver. A page of your own that changes flags
  for a client's administrator sets `AsClient`/`asClient`: the store then refuses a locked or operators' flag.
- **Do not declare the key `tracing-capture`.** The flags module declares it (`flags.TracingCapture`,
  Java `Flags.TRACING_CAPTURE`, Rust `seroni_flags::TRACING_CAPTURE_KEY` / `tracing_capture()`,
  TypeScript `TRACING_CAPTURE_FLAG`), for
  operators only, and a second declaration is refused. Do not build another capture switch.
- **Name the driver.** The platform driver (`logres.PlatformFlags`, `PlatformFlags.driver`,
  TypeScript `platformFlags` from `@seroni/logres/flags`)
  for a service on FlowCatalyst, else database or Redis (`flagsdb.Driver`, `flagsredis.Driver`,
  `DatabaseFlagStores`, `RedisFlagStores`, `PostgresFlagStore`, `RedisFlagStore`, TypeScript
  `postgresFlagsDriver`, `redisFlagsDriver`). Redis keys are the application's own
  (`fw:flags:<app>:`; TypeScript needs the `application` option). Rust: run
  `PostgresFlagStore::sync_definitions` at the start. Memory is for tests only.
- **Remove a `RELEASE` or `EXPERIMENT` flag once it is settled**, and do not remove an `ENUM`
  variant that is still stored: evaluation then falls back to the code default.

## Client settings

A setting has a key, a type, a default and a rule: Go `clientsettings.NewSetting` / `MustSetting`
with `WithRule`, Java `ClientSetting.of(key, type, default).rule(...)`, Rust `ClientSetting::new(key, default)?.with_rule(...)`
(`seroni-client-settings`), TypeScript `defineSetting(key, codec, default)` then `withRule(...)`
(`@seroni/client-settings`, codecs in `SettingCodecs`). Reading is Go `clientsettings.Read(ctx, store, client, setting)`,
Java and TypeScript `store.get(client, setting)`, Rust `ClientSettingsStore::get(&client, &setting)`.
Writing is a use case of your own (Rust uses `ClientSettingsRepository` + `ClientSettings::with` in a
`Plan::save`; TypeScript `ClientSettingsRepository` `forClient`, `with` and `savePlan`):

```go
current, err := u.Settings.ForClient(ctx, db, cx.Client())
saved, err := clientsettings.With(current.Settings(), SLA, m)
// plan: usecase.NewPlan(ev, u.Settings.Step(cx, current, saved))
```

- **Write a setting only through a use case**, so the change is authorized, versioned and audited.
  The framework supplies no endpoint and no page for it.
- **Check the rule in the validate phase** (`Setting.Check`, Java and TypeScript `setting.check(value)`, Rust
  `ClientSetting::check`), so callers get a validation error with the rule's message.
- **Never put a secret in a setting**: settings are stored as plain JSON. Store the reference.
- **Read once per request or job.** There is no cache, so every read is a query. When a later change
  must not move work in progress, record the value on your own record when the work starts.
- **A value you filter, sort or join on across clients is a column of your own table**, and a list
  that grows is an aggregate of its own: all of a client's settings are one row with one version.

## Configuration and secrets

- **Declare each setting once, in the code that reads it**: Go `config.Declare`, Java
  `Setting.string(key)` on `app.module(id).declare`, Rust `seroni_core::config::Setting::new` on
  `Declarations::setting`, TypeScript `Setting` + `loadConfig` (`@seroni/core`). Values are fixed at start-up; there is no hot reload.
- **Claim your component** (Go `Declarer.ClaimComponent`, Java `Declarer.claimComponent`, Rust
  `Declarations::claim_component`, TypeScript `claimComponent` on the declarations), so a misspelt key under it fails start-up instead of being ignored.
- **No secret in the repository**: no password, token or key in code, configuration, tests or
  documents. A secret is a setting of type secret (Go `config.SecretValue`, Java `Setting.secret`,
  Rust `seroni_core::Secret`, TypeScript `Secret` in `@seroni/core`) with no default, set by its environment variable. On a developer's machine it goes in `.env.local`;
  it is git-ignored and read only when `APP_ENV` is `local` or `test` (a non-empty secret in the committed `.env` fails the start).
- **Reveal a secret only where you hand it to the library that needs it**, and never log the
  revealed string. Compare a presented credential with `Matches` / `matches` (constant time), not `==`.
- **Resolve a client's secret for the client of the `Context`**: Go `resolver.Require(ctx, cx.Client(), ref)`,
  Java `resolver.require(ctx.client(), ref)`, Rust `SecretsResolver::resolve(cx.client(), &ref)` (`seroni-secrets`),
  TypeScript `resolver.require(ctx.client, ref)` on a `SecretResolver` over `envSecretStore` /
  `fileSecretStore` / `cachedSecretStore` (`@seroni/secrets`).
  The client never comes from the reference, so an edited reference cannot reach another client's secret.
- **Do not write a client's credential from application code.** An operator sets it in the store.

## When you are done

- A test evaluates the flag on and off for a client with the fake/memory store, refreshing after each change.
- A long-running aggregate reads the pinned value, and a test toggles the flag half-way to show it.
- The setting's use case is tested for the change, for a value the rule refuses and for a caller
  without the permission.
- The diff holds no secret value, and a new configuration key is in the application's deployment
  notes.
