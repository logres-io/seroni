---
name: flowcatalyst-client-lifecycle
description: Use when an application built on the FlowCatalyst framework must do something when a client (a tenant) arrives, is suspended, returns or leaves, must refuse a suspended client's requests, must hand a leaving client its data and then delete it by a date, or needs the list of clients it serves (Go `clientlifecycle` with `logres.ServeClientLifecycle`, Java `seroni-data` `ClientLifecycle` with `ClientLifecycleReceiver` in `seroni-logres`, Rust `seroni-client-lifecycle` `ClientRegistry` with `serve_client_lifecycle`, TypeScript `@seroni/client-lifecycle` `ClientRegistry` with `serveClientLifecycle`). Covers the registry, the gate, the hooks, the export, the purge and its proof, and tests.
---

# Clients that arrive, are held and leave

Go `clientlifecycle` with the receiving half in `logres`; Java
`seroni-data` (`ClientLifecycle`, `ClientRegistry`) with `ClientLifecycleReceiver` in
`seroni-logres`; Rust `seroni-client-lifecycle` (`ClientLifecycleModule`, `ClientRegistry`)
with `seroni_logres::serve_client_lifecycle` (optional `client-lifecycle` feature on `seroni-logres`);
TypeScript `@seroni/client-lifecycle` (`ClientLifecycleModule`, `ClientRegistry`) with
`serveClientLifecycle` from `@seroni/logres/client-lifecycle`.

The platform decides which clients an application serves, which are held and which leave, and by
when a leaving client's data must be gone. The module keeps the registry `fw_clients` from what the
platform says, refuses requests and holds deliveries for a client that is not served, and runs the
**hooks** your modules register at each transition. An offboarding exports the client's data, waits
for the date with a durable timer, claims it on the platform, destroys the client's data key,
runs your purge hooks, deletes the framework's rows and your objects, writes a proof and reports it.

Full page: <https://docs.logres.io/framework/core/client-lifecycle/>.

## Before you start

1. The module needs the long-run module, the use-case runner and, with the platform, the
   FlowCatalyst module with its receivers and `flowcatalyst.subscription-target-base-url` set.
2. Complete examples are in the framework's tests: `go/clientlifecycle/harness_test.go`, Java
   `java/seroni-data/src/test/java/io/logres/seroni/clientlifecycle/Rig.java`, Rust
   `rust/crates/seroni-client-lifecycle/tests/`, TypeScript `ts/packages/client-lifecycle/test/rig.ts`.

## The parts

| Part | Go | Java (`ClientLifecycle`) | Rust (`seroni-client-lifecycle`) | TypeScript (`@seroni/client-lifecycle`) |
|---|---|---|---|---|
| Declare and build | `clientlifecycle.Declare(app, web, ...)`, `cl.Build(...)` | `ClientLifecycle.declare(app)...register()`, `ClientLifecycle.builder(...)...mount(routes)` | `app.module(ClientLifecycleModule::new()...)`; `declared.builder().db(db).long_runs(runs)...build(boot)`; `registry.mount(&mut router)` | `app.module(ClientLifecycleModule)`; `ClientRegistry.builder().declared(d).db(db).longRuns(runs).runner(runner)...build(boot)`; `exportRoutes(registry)` |
| Exports and purge | `ExportStore`, `ObjectStores`, `PurgePrefix` | `.exportStore`, `.objectStores`, `.purgePrefix` | `.export_store`, `.object_stores`, `.purge_prefix` | `.exportStore(stores, name)`, `.objectStores`, `.purgePrefix` |
| Data key & locks | `WithProtector`, `WithLocks` | `.protector`, `.locks` | `.with_protector`, `.with_locks` | `.withProtector`, `.withLocks` |
| Platform half | `logres.ServeClientLifecycle(fc, registry)` | `ClientLifecycleReceiver.declare(app)`, `fc.serveClientLifecycle(registry)` | `seroni_logres::serve_client_lifecycle(&receivers, &registry, app)` | `serveClientLifecycle(fc, registry)` (`@seroni/logres/client-lifecycle`) |
| Request gate | `authModule.GateClients(registry.Check)` | `auth.resolver().gateClients(registry::check)` | `router.client_gate(registry.gate())` (`ClientGate`) | `gateContextResolver(resolver, registry)` or `clientGateMiddleware(registry)` |
| Existing / static | `AdoptExisting()`, `Static(clients...)` | `.adoptExistingClients()`, `.staticClients(clients...)` | `.adopt_existing()`, `.static_clients(clients)` + `start_static()` | `.adoptExisting()`, `.staticClients(clients)` + `startStatic()` |

**The protector is required when the application protects fields.** An application that declares
protected fields (`protect.Declare`, Java `Protector.declare`, Rust `ProtectModule`) must hand its
protector to the client lifecycle. Without it a purge would report the client erased and leave its
data key, so start-up refuses the application (tenant-lifecycle contract section 9.4, step 4). An
application with static clients is exempt: it never purges.

## Hooks

In Java and TypeScript (`onOnboard`, `onSuspend`, `onResume`, `onExport`, `beforeErase`, `onPurge`)
and Rust (`on_onboard`, `on_suspend`, `on_resume`, `on_export`, `before_erase`, `on_purge`) each is a
method on `ClientRegistry` called during build.

| Hook | Runs | Order |
|---|---|---|
| `OnOnboard` / `on_onboard` | before the client is `ACTIVE`; its requests get `503 CLIENT_NOT_READY` meanwhile | registration |
| `OnSuspend`, `OnResume` / `on_suspend`, `on_resume` | after the state is written | registration |
| `OnExport` / `on_export` | in an export run; write files with `s.Write` / `ExportStep::write` | registration |
| `BeforeErase` / `before_erase` | at the start of the purge, while the key still opens the data | registration |
| `OnPurge` / `on_purge` | after the key is destroyed | **reverse** |

A purge hook and an onboarding hook, from the Go and Java tests:

```go
return clientlifecycle.OnPurge(r.registry, "tickets", func(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
	tag, err := s.Tx.Conn().Exec(ctx, "DELETE FROM tickets WHERE client_id = $1", cx.Client().String())
	if err != nil {
		return clientlifecycle.Outcome[none]{}, err
	}
	return s.Done(tag.RowsAffected()), nil
})
```

```java
registry.onPurge("tickets", None.class, (cx, s) -> {
  try (PreparedStatement ps = s.tx().connection().prepareStatement("DELETE FROM tickets WHERE client_id = ?")) {
    ps.setString(1, cx.client().value());
    return s.done(ps.executeUpdate());
  }
});
```

A step answers Go `s.Continue(next)` / `s.Done(count)` / `s.Fail(code, message)`, Java
`continueWith` / `done` / `fail`, or Rust `HookOutcome::cont(next)` / `HookOutcome::done(count)` /
`HookOutcome::fail(code, message)`, or TypeScript the `continue(next)`, `done(count)` and
`fail(code, message)` of `HookOutcomes`. An error/exception retries with the long run's backoff.

## Rules

- **Take the list of clients from the registry**: `registry.Active` / `active`, `registry.OnlyActive`
  / `only_active`, or `clientlifecycle.Each` / `ClientRegistry::each` in place of `fw.EachClient` /
  `seroni_core::each_client` (TypeScript: `eachClient` over `registry.active()`). A held client is then left out without extra code.
- **Only an announced offboarding purges.** A client deleted, deactivated or disabled on the
  platform is held, never erased: a mistake there must not destroy data.
- **Never start a purge, a claim or a key destruction yourself**, and add no route that does. The
  timer, the reconcile and an operator's admin operations start it; the platform's claim decides.
- **Do not subscribe to `platform:admin:client:*` or handle `platform:lifecycle:client:changed`.**
  They carry other clients' data, or are the module's; register nothing on the endpoint
  `client-lifecycle`.
- **Place the gate in both edges** and check the state nowhere else. Mark with
  `httpfw.OpenToHeldClients()` (Rust `RouteOptions::open_to_held_clients`, TypeScript
  `openToHeldClients(route)`) only a route a held
  client must still reach; the export routes are marked already.
- **A hook is a bounded step, safe to repeat.** It writes through `s.Tx` / `tx`, so its work commits
  with the checkpoint; a step can run twice and a failed transition starts again from its first hook.
- **A hook deletes and reads by the `Context`'s client**, never by a client taken from its
  checkpoint. Anything outside the transaction (an HTTP call, an object write) is keyed on run id
  and step number.
- **Delete in bounded batches**: return `Continue` / `cont` until a batch deletes nothing.
- **Rows the law says to keep** are reported with Go `s.Done(n).Kept(count, basis, until)`, Rust
  `HookOutcome::done(n).kept(count, basis, until)` or TypeScript `done(n, { kept })` of
  `HookOutcomes` (`Kept`); what is left is `Remaining(count)` /
  `remaining(count)`. A remainder above what was kept fails the run.
- **A purge prefix ends with `/` after the client segment** (`clients/{client}/`), because
  `clients/c1` is also a prefix of `clients/c10/`. Start-up refuses a prefix without the client.
- **No customer data in a failure code or message**: the code is stored on the row and in the
  proof, the message is logged.
- **Do not write to `fw_clients` or `fw_client_purges`.** The proof is kept for ever and is not
  partitioned by ruling.

## Tests

Go `clientlifecycletest.New(registry, runs, db, clock, application)`, Java
`ClientLifecycleTestPlatform.of(registry, runs, dataSource, clock, application)`, and Rust
`seroni_client_lifecycle::testing::ClientLifecycleTestPlatform::new(registry, runs, db, clock, application)`,
and TypeScript `ClientLifecycleTestPlatform.create({ registry, db, clock, application })` stand in for the platform: `Serve`/`serve`, `Suspend`/`suspend`, `Disable`/`disable`,
`Offboard`/`offboard`, `CancelOffboarding`/`cancel_offboarding`, then `Announce`/`announce` and
`Run`/`run` to deliver; move the clock and run again for timers. See `flowcatalyst-testing`.

## When you are done

- A test serves a client and asserts the onboarding hook's rows, then that `registry.Check` /
  `ClientRegistry::check` answers `CLIENT_SUSPENDED` after `Suspend` / `suspend`.
- A test offboards a client, moves the clock past the purge, and asserts the client's rows and
  objects are gone, `registry.Proofs` / `ClientRegistry::proofs` has one proof, and the platform
  has the report.
- A test runs each hook twice for one client and asserts one effect.
- An alert exists on `fw_client_lifecycle_purge_overdue` and `fw_client_lifecycle_stuck`.
