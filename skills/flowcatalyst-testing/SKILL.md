---
name: flowcatalyst-testing
description: Use when writing or fixing tests in an application built on the FlowCatalyst framework (Go `fwtest`, `usecase/usecasetest`, `logres/fakeplatform`, `auth/authtest`, `longrun/longruntest`, `clientlifecycle/clientlifecycletest`; Java `seroni-testing`, `TestClient` and `AuthTesting` in `seroni-http`, `ReceiverTesting` in `seroni-logres`, `OutboxTesting`, `LongRunTestPlatform`, `MeteringTestPlatform`, `WrittenMail` and `ClientLifecycleTestPlatform` in `seroni-data`; Rust `seroni-test`, `seroni-http` `TestClient`, `seroni-logres`, `seroni-longrun`, `seroni-client-lifecycle`, `seroni-doclinks`, `seroni-mail`, `seroni-metering`; TypeScript `@seroni/testing`, `@seroni/http` `TestClient`, `@seroni/db` `assertQueriesValid`, the `testing` entries of `@seroni/usecase`, `@seroni/auth`, `@seroni/httpclient` and `@seroni/logres`), to decide which test kit to use, what a test must assert, fixing the clock and ids, and what a test must never do.
---

# Testing an application

Tests run against **real PostgreSQL and Redis**, never a mock database. The version check, the
client filter, the rollback and the outbox row are the database's own behaviour, and a mock only
answers what its author expected. Go and Java start an embedded PostgreSQL per test process without
Docker; Rust `seroni-test` uses `FW_TEST_DATABASE_URL` / `FW_TEST_REDIS_URL` or starts one Testcontainers
`postgres:18-alpine` / `redis:8-alpine` per test binary with a fresh database per test.

Full page: <https://docs.logres.io/framework/testing/testing/>.
Receivers and signed deliveries: <https://docs.logres.io/framework/logres/receivers/>.
Browser tests: <https://docs.logres.io/framework/testing/e2e-kit/>.

## Before you start

1. Find a test of the same kind in the application and copy its set-up. The orders example in the
   framework's repository has examples in all four languages: Go `go/examples/orders-demo`
   (`orders/orders_test.go`, `ordersweb/web_test.go`), Java `java/examples/orders-demo` (`OrdersDemoTest`,
   `OrdersApiTest`), Rust `rust/examples/orders-demo/tests/`, TypeScript
   `ts/examples/orders-demo/test/orders-demo.test.ts` (run under `bun run test:bun` and `bun run test:node`),
   and the `test/` folder of the service `seroni new --lang ts` writes.
2. Choose the level from the table below. Most tests are use-case tests.
3. In Go, a package whose tests use PostgreSQL or Redis needs a `TestMain` calling `fwtest.Main`
   and `fwtest.Template`, then `fwtest.NewDatabase(t)` clones the template per test:

```go
func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		return database.ApplyMigrations(ctx, db, []fw.MigrationSet{
			{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()},
			{Module: orders.ModuleID, Files: orders.Migrations()},
		}, slog.New(slog.DiscardHandler))
	}))
}
```

## What to test where, and what it must assert

| What you changed | Test | It must assert |
|---|---|---|
| A use case | the real use case on a real database | the result; the committed aggregate; the event and its row in `outbox_messages`; that a rejected command writes nothing; the no-change outcome; that another client cannot see or change the record |
| An HTTP operation | the route, through the whole pipeline | the success status and body; a `400` naming each bad field; each declared error's status and code; `403` without the permission; `401` without credentials. Not the business rules again |
| A dispatch handler or scheduled job | a signed delivery, built from the outbox row your use case wrote | the handler's answer; that a second delivery does not repeat its effect; a reject for data it can never process |
| A repository (Go) | `usecasetest.Repository(t, usecasetest.Harness{...})` | the contract's subtests pass |
| A long run | Go `longruntest.New`, Java `LongRunTestPlatform.of`, Rust `seroni_longrun::testing::LongRunTestPlatform::new` | the run's end state and what its steps wrote |
| A workflow | Go `workflowtest.New`, Java `WorkflowTestPlatform.of`, Rust `seroni_workflow::testing::WorkflowTestPlatform::new`, TypeScript `new WorkflowTestPlatform` (`flowcatalyst-workflow`) | the state after each delivery, a signal, the timeout edge, the output or the failure code |
| A client lifecycle hook | Go `clientlifecycletest.New`, Java `ClientLifecycleTestPlatform.of`, Rust `seroni_client_lifecycle::testing::ClientLifecycleTestPlatform::new` | client state; hook rows; after purge, no rows, no objects and one proof (`flowcatalyst-client-lifecycle`) |
| A page of the SPA | a few journeys with the browser kit, used from a checkout of the framework | the journey; a clean content security policy; axe |

A rejection that writes nothing, from the Java orders example:

```java
@Test
void aRejectedCommandWritesNothing() {
  String id = placeOrder(acme);
  int outbox = count("SELECT count(*) FROM outbox_messages");
  assertThat(failed(useCases.run(orders.addLine(), context(acme), new AddLine(id, "X", 0, 1))).code())
      .isEqualTo("QUANTITY_INVALID");
  assertThat(order(id)).isEqualTo("1:OPEN:0");
  assertThat(count("SELECT count(*) FROM outbox_messages")).isEqualTo(outbox);
}
```

## The kits

| You need | Go | Java | Rust | TypeScript (`@seroni/testing`) |
|---|---|---|---|---|
| PostgreSQL | `fwtest.NewDatabase(t)` | `PostgresFixture` (`start()`, `reset()`) | `seroni_test::postgres().await?.fresh_database().await?` | `acquireTestPostgres()` + `createIsolatedDatabase(url)` |
| Redis | `fwtest.NewRedis(t)` | `RedisFixture` | `seroni_test::redis().await?` + `unique_prefix()` | `acquireTestRedis()` |
| Movable clock | `fwtest.NewClock(start)`: `Set`, `Advance` | `AppOptions.builder().instantSource(...)` | `seroni_core::ManualClock` / `FixedClock` | `FakeClock` (`advanceMs`, `setWallIso`) |
| Wired app | `fw.WithEnvironment`, `WithConfigDir`, `WithClock` | `AppOptions.builder().environment(...)` | `AppBuilder::{environment, config_dir, clock}` | `App` + explicit `clock` / `ids` |
| HTTP without a port | `fwtest.NewClient(handler)` (`As`, `WithBearer`) | `TestClient`, `TestResponse` | `seroni_http::TestClient`, `TestResponse` | `TestClient` (`@seroni/http`) |
| Outbound HTTP fake | `httpclienttest.New()` (`OnJSON`, `OnSequence`, `PreventStrayRequests`) | `FakeHttpClients.create()` (`onJson`, `onSequence`, `preventStrayRequests`) | `seroni_httpclient::testing::FakeHttp::new()` (`on_json`, `on_sequence`, `prevent_stray_requests`) | `new FakeHttp()` (`on`, `onSequence`, `preventStrayRequests`; `@seroni/httpclient/testing`) |
| Outbox and audit | `usecasetest.AssertEmitted`, `OutboxEvents`, `AuditLogs` | `OutboxTesting.assertEmitted`, `eventsOf`, `auditLogs` | `seroni-usecase` (`outbox_messages` rows on `Db`) | `assertEmitted`, `emittedEvents`, `writtenAuditLogs`, `writtenDispatchJobs` (`@seroni/usecase/testing`); `writtenPushes` |
| Signed-in caller | `authtest.Start(clock)`; `Testing().Cookie(...)` | `AuthTesting.of(auth).cookie(...)`; `TestOidcProvider` | `seroni-auth` (`testing::TestFieldDevice`, test resolver) | `testUser`, `testSessionCookie`, `TestLoginProvider` (`@seroni/auth/testing`) |
| Platform deliveries | `fakeplatform`: `JobFromOutbox`, `Deliver`, `DeliverTo` | `FakePlatform`, `ReceiverTesting` | `seroni_logres`: `TestDelivery::{of_job, of_event}`, `deliver`, `deliver_to` | `@seroni/logres/testing`: `jobFromOutbox`, `jobFromEvent`, `deliver` (with an endpoint), `FakePlatform` |
| Metering / mail / links | `meteringtest`, `mailtest`, `doclinkstest` | `MeteringTestPlatform`, `WrittenMail`, `DocumentLinksTesting` | `seroni_metering::testing`, `seroni_mail::testing`, `seroni_doclinks::testing` | `TestMeteringPlatform`, `recordedUsage`; `writtenMail`; `doclinkstest` |
| OpenAPI / MCP / SQL | `fwtest.OpenAPI(t, web)` | `OpenApiTesting.assertCommitted`, `McpTesting.assertCommitted`, `SqlSchemaCheck.verify` | `Router::emit_openapi`, `seroni_mcp::assert_committed` | `assertCommitted` (`@seroni/openapi`), `toolsDocument()` of the MCP module, `assertQueriesValid(db, queries)` (`@seroni/db`) |

The contract suites (Go `locks/lockstest`, `objectstore/objectstoretest`, `auth/storetest`; Java
`LockStoreContract`, `ObjectStoreContract`, `IdempotencyStoreContract`) are for driver authors.
Application code that takes a lock uses the memory lock store in its tests.

## Rules

- **Never mock the database or the repository.** The mock hides the version check, the client
  filter and the rollback, which are what the test is for. Run `usecasetest.Repository` (Go) or a
  real stale-version update/delete test for every aggregate repository so `WHERE ... AND version =`
  is proved against PostgreSQL.
- **Time comes from the injected clock.** Give the test's clock to the application and move it.
  Code that reads the system clock writes event times and audit rows a test cannot predict.
- **Never sleep to wait for time to pass.** Advance the clock and deliver what is due yourself: a
  sleeping test is slow, and it fails on a busy machine.
- **Ids come from the injected id source** (Go `fw.NewIds(clock)` / `b.Ids()`, Java `Ids`, Rust
  `Boot::ids` / `AppBuilder::seeded_ids`, TypeScript `deterministicIds(clock)`). Read ids from results; never hard-code one.
- **Each test starts from its own state.** In Go and Rust take a fresh database per test and a
  unique Redis prefix so tests run in parallel. In Java call `pg.reset()` before each test.
- **Put `APP_ENV` in the environment map.** Without it the environment is `local`, and `local` and
  `test` both read the developer's secrets file (Go `.env.local`, other languages `config/secrets.local.yaml`), so tests differ per machine. Use
  another name (`ci`) unless the test needs `test` for a sign-in helper or an override.
- **Never point a test at port 15432 or 8080.** They belong to the local development platform. Take a
  free port (Go `fwtest.FreePort()`, Java `HTTP_PORT=0`).
- **Do not skip a Redis test.** It needs real Lua behaviour. A test that asks for Redis fails
  without Redis or `FW_TEST_REDIS_URL`, on purpose.
- **Sign a delivery with the application's clock.** The receiver refuses a timestamp outside its
  tolerance, so build the application with the same clock the test signs with.
- **Build a delivery from the outbox row, not by hand.** For a named endpoint give its name: Go
  `fakeplatform.DeliverTo`, Java `ReceiverTesting.deliver`, Rust `seroni_logres::deliver_to`,
  TypeScript `deliver(signing, job, endpoint)`.
- **A cookie request with an unsafe method sends `Sec-Fetch-Site: same-origin`.** The sessions
  guard refuses it otherwise, and the test would be testing the guard.
- **Sign a caller in through the kit, never through a back door in the application.** Test helpers
  are refused unless `APP_ENV` is `test`, so they cannot reach a deployed service.
- **Test a use case that is run joined inside the transaction that owns it**, so it reads the caller's writes and its
  mail or push goes out only after that commit: Go `usecasetest.InTx(ctx, db, func(tx *database.Tx) error {..})` (it
  commits when the work returns nil, rolls back on an error; `usecasetest.Begin`, `Commit` and `Rollback` give the steps), and the same
  with a rollback to show nothing was sent. In the others begin it through the framework's database type (Rust `db.begin_read_committed()`), never a raw connection: a joined run on one is refused.
- **Replace a collaborator by passing a fake during build**, keeping everything else wired as in
  production.
- **Drive client lifecycle with `clientlifecycletest` / `ClientLifecycleTestPlatform` (TypeScript
  too), not by writing `fw_clients` rows**, and **drive long runs with `longruntest` /
  `LongRunTestPlatform`**, never together with the local driver.
- **Keep business rules out of HTTP and browser tests.** They are slower there and fail for
  unrelated reasons.
- **No secrets in tests.** Fixtures provide database addresses and credentials.

## When you are done

- The use case has a test for the commit, for each rejection and for the no-change outcome.
- Each operation has a test for the permission and for each declared error.
- Each dispatch handler is delivered its job twice, and the effect happens once.
- No test sleeps, reads the system clock, or needs another test to have run first.
