# Contract: database connections, migrations and Redis connections

Status: M1. The write path (unit of work, repositories, optimistic locking) is M2 and has its
own contract.

## 1. Database instances

*Amended 2026-10-14 ([config and code](config-and-code.md), sections 3.2, 3.3 and 11): instances are
connections and stay configuration with every key below, except `driver`, which is removed (a
leftover one fails start-up). The pool keys and Redis `timeout` are now range-checked at start-up
(`pool.max` 1 to 1000, `pool.min-idle` 0 to `pool.max`, `pool.connect-timeout` 250 ms to 5 min,
`pool.login-timeout` 1 s to 5 min in whole seconds (added 2026-10-17, section 1.1),
Redis `timeout` more than 0 and at most 5 min); a connect timeout under 250 ms is no longer raised
silently.*

PostgreSQL only in M1. Named instances, configured like any capability:

```yaml
database:
  default: main
  instances:
    main:
      url: jdbc:postgresql://localhost:5432/app
      username: app
      password: ""          # a secret: give it in secrets.local.yaml or DATABASE_INSTANCES_MAIN_PASSWORD
      pool: { max: 10, min-idle: 1, connect-timeout: 5s, login-timeout: 10s }
      migrate: true
```

- Each instance is a virtual-thread connection pool (`VirtualConnectionPool`, zero platform threads,
  O(1) `PoolStats`, LIFO idle stack, staggered `maxLifetime` rotation, optional `keepalive` and
  `leak-detection`) over the PostgreSQL JDBC driver. `password` is read as a `Secret`.
- `Databases` (the registry) gives `get(name)` and `defaultInstance()`; each instance exposes its
  `javax.sql.DataSource`, `poolStats()`, and a `ping()` used as its health check
  (`database:<name>`).
- Start-up opens one connection per instance and fails, naming the instance and the cause, if it
  cannot. Pools are closed at shutdown.

### 1.0 A pool of the host (Go, added 2026-12-20)

For a process that **embeds** a framework application beside its own code and already has its
pool (the Logres platform's push gateway). An application of its own configures its instances as
above and does not use this.

`database.Declare(app, database.WithPool(name, pool))` hands the module a `*pgxpool.Pool` the host
owns, as the instance `name`. It replaces what such a host had to do before: write a throwaway
configuration file to make an instance exist (an instance exists only when a file names it),
take its own database URL apart to pass the password as the instance's secret, and open a second
pool on the same database.

- To every module the instance is like a configured one: `Databases.Get(name)` returns it,
  `database.Connect` pings it and fails the start when it does not answer, it has the critical
  health check `database:<name>`, and `database.Migrate` applies the migration sets to it when it
  is the default and the host calls `Migrate`.
- Nothing about it is configured. No key under `database.instances.<name>` is read. A configured
  instance of the same name is a start-up problem, and so are a nil pool, a name that is not an
  instance name (`[a-z][a-z0-9-]*`) and a name handed over twice; all are reported together.
- **It is not closed at shutdown.** The host closes it, after the application has stopped.
- **Its statements are not timed or traced by the framework.** The tracer is part of a pool's
  configuration when the pool is opened, so the instance's statement metrics and spans (tracing
  contract) are missing unless the host's own pool configuration provides them. A host that
  wants them opens a pool of its own for the gateway from a configured instance instead.
- The default instance: with no configured instance, the first pool handed over. When instances
  are configured too, the default is chosen among those as usual; `database.default` names a
  configured instance, never a host's.

A host may hand over its one pool or a second, smaller one it opened for the embedded
application. A separate pool keeps the embedded application's connections from competing with
the host's, which matters for an application that holds connections for a long time (a relay's
lock, a listener).

Java, Rust and TypeScript have no such host today, and no such option.

### 1.1 Login timeout (added 2026-10-17)

`pool.connect-timeout` is how long a *caller* waits for a connection from the pool. It cannot stop
the attempt the pool already started: a server that accepts the TCP connection and never answers
(a wedged container, a proxy with nothing behind it) leaves that attempt, and the pool's close
after a failed start, waiting on the driver. `pool.login-timeout` is the driver's own limit for one
attempt (TCP connect, TLS, authentication), passed to the PostgreSQL JDBC driver as `loginTimeout`.

- Default `10s`, range 1 s to 5 min, **whole seconds** (the driver counts seconds); checked at
  start-up like the other pool keys (`1500ms` is refused, not rounded). Environment variable
  `DATABASE_INSTANCES_<NAME>_POOL_LOGIN_TIMEOUT`. A service/connection setting, so configuration
  (config-and-code contract, section 3.2).
- Why 10 s: twice the default `connect-timeout` (5 s), so on a normal failure the caller's timeout
  speaks first and the login timeout only bounds what is left behind; it equals the PostgreSQL
  driver's own default TCP connect limit. The 250 ms floor of `connect-timeout` avoids accidental
  sub-quarter-second timeouts; the driver cannot express less than 1 s, hence the different floor.
- A start-up that fails on a timeout says so: `cannot connect to database instance '<name>': ...
  (limits: pool.connect-timeout ..., pool.login-timeout ...; the database is not answering, ...)`.
- Java only. The Go, Rust and TypeScript database modules do not read the key, and need not (owner ruling 2026-10-17: no parity; recorded only).

## 2. Migrations

*Amendments written 2026-11-17 and **not built**: [migration management](migrations.md) makes the runner a
public engine with a status read and a `migrate` command, adds four nullable columns to the history table,
lets a set target any instance (so `migrate` counts on each), adds adoption and guarded files, and makes
problems of the files alone fail start-up whatever `migrate` says. Until it is built the rules below are the behaviour.*

- Plain SQL files, forward only, named `V<version>__<description>.sql` with a positive integer
  version (`V0001__create_lock_table.sql`).
- Every module may contribute one migration set during `register`: its module id plus a
  classpath location. The application's own module contributes its set the same way. Sets are
  applied in module registration order; within a set, by version.
- Migrations apply to the **default** database instance, and only when its `migrate` is true
  (default true).
- History table `fw_schema_history`: `module text, version int, description text, checksum text
  (SHA-256 of the file bytes, hex), applied_at timestamptz`, primary key `(module, version)`.
- Each file runs in its own transaction with its history row. A file that fails rolls back and
  fails start-up, naming the module, the file and the database error.
- **A file outside a transaction** (amended 2026-12-18, built in Go, Java, Rust and TypeScript). A file whose first line is exactly `-- no-transaction` (trailing blanks and a `\r`
  allowed; sqlx's marker, and the platform SDK's) runs outside a transaction: for a statement
  PostgreSQL refuses in one, `CREATE INDEX CONCURRENTLY` above all, which is how an index is added to
  a table that may be large. The rules for such a file:
  - It holds **one statement** (comments aside), sent as one simple-protocol request: PostgreSQL runs a
    request of several statements in one implicit transaction, and refuses `CONCURRENTLY` there.
  - The statement runs alone, then the runner checks it left no INVALID index, then it writes the
    history row, each in auto-commit. They are not atomic: a process that stops between them runs the
    file again at its next start, so the statement must be safe to run again (`IF NOT EXISTS`).
  - A failed statement is not rolled back and writes no history row; start-up fails with
    `migration failed; it ran outside a transaction, so nothing was rolled back: <error>`.
  - **INVALID indexes.** A `CREATE INDEX CONCURRENTLY` that fails or is cancelled leaves an INVALID
    index, and `IF NOT EXISTS` passes over it on the next run. So after the statement the runner lists
    the indexes of the current schema that are not valid and that no session is building
    (`pg_index.indisvalid` false, relkind `i`, not in `pg_stat_progress_create_index`; a partitioned
    index made `ON ONLY` a parent is invalid by design and is left out). When there is one, start-up
    fails without the history row: `INVALID index <names>: a CREATE INDEX CONCURRENTLY that failed or
    was cancelled leaves one, and IF NOT EXISTS passes over it. The file is not recorded as applied;
    run DROP INDEX CONCURRENTLY <name>; and start again`. The runner never drops an index itself: the
    operator decides (the platform's `logres outbox create-index` refuses the same way).
  - A file without the marker is unchanged; the marker anywhere but the first line is an ordinary
    comment.
- The run holds a PostgreSQL advisory lock for its whole duration, so instances starting together
  apply each file once. A runner takes it with `pg_try_advisory_lock`, tried every 200 ms, and never
  waits inside `pg_advisory_lock` (amended 2026-12-18): a session waiting inside a statement holds a
  snapshot, a `CREATE INDEX CONCURRENTLY` of the lock's holder waits for every older snapshot, and the
  deadlock detector then ends the build or the waiting runner. (A runner of an older release still
  waits in `pg_advisory_lock`; when it starts while a newer one builds an index, one of the two fails
  and the next start succeeds.)
- Fails start-up: an applied file whose checksum changed; an applied version whose file is gone;
  a file with a version below the highest applied version of its set that was never applied;
  two files with one version.
- A module whose code needs a table on a non-default instance must check the table exists at boot
  and fail start-up with a message saying migrations do not run there.

## 3. Redis connections

```yaml
redis:
  default: default
  instances:
    default: { url: "redis://localhost:6379/0", timeout: 2s }
```

- One standalone Redis or Valkey server per instance. Redis Cluster and Sentinel are out of scope
  in M1.
- `url` may carry user and password; a separate `password` key is read as a `Secret` and wins.
- `RedisConnections` gives `get(name)` and `defaultInstance()`; each exposes a client the lock and
  later the cache drivers use, and a `ping()` health check (`redis:<name>`).
- Start-up pings each instance and fails, naming it, if it cannot.
- The client library is blocking (Jedis), used from virtual threads. Its pool is closed at
  shutdown.
