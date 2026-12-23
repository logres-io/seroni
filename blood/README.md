# Seroni on Blood

Experimental. Built on Blood 0.0.19, which is a pre-alpha: do not run it in production.

| Package | What it holds |
|---|---|
| `core` (`seroni`) | ids, errors, the request context |
| `config` (`seroni.config`) | declared settings, `.env` files, every problem at once |
| `data` (`seroni.data`) | use cases, the runner, the outbox, migrations; PostgreSQL |
| `http` (`seroni.http`) | routes with their access rule, checked parameters and bodies, the error envelope, OpenAPI, the server |
| `auth` (`seroni.auth`) | the platform's tokens (RS256), browser sign-in, sessions, the rules against other sites |
| `auth-database` (`seroni.auth.database`) | sessions in PostgreSQL |
| `examples/orders` | a small service with all of it |

## Run it

```sh
blood check
blood test                # the data tests need PostgreSQL: SERONI_TEST_DATABASE_URL
blood build orders.main -o ./orders-service
```

The example needs `DATABASE_INSTANCES_MAIN_URL`, `AUTH_ISSUER`, `AUTH_CLIENT_ID` and `AUTH_PUBLIC_BASE_URL`, in
`.env.local` or the environment, and `AUTH_CLIENT_SECRET` for a confidential client.

```sh
./orders-service openapi --out openapi.json    # needs no settings and no database
python3 examples/orders/e2e.py ./orders-service "$EMPTY_DATABASE_URL"
```

The second runs the service against a stand-in platform that signs real tokens: a whole sign-in, sign-out, and
the answers that must be refused.

## Sessions

Pick a store: `seroni.auth.database.Store(pool)`, `seroni.auth.Store.Memory` (one instance, or tests), or
`seroni.auth.Store.Cookie(keys)`, which keeps nothing on the server and so cannot revoke a copied cookie.
A session has roles and no permissions of its own: `seroni.auth.Permissions.ByRole(table)` says what each role
may do.

## How it differs from the other languages

- **A use case is pure.** A Blood trait cannot reach the outside world, so `load` returns statements and
  `execute` returns a plan. Only the runner touches the database, and a rule is tested without one.
- **Reads belong to the load step.** `execute` cannot read anything more.
- **Dependencies are in the signature.** Code that makes an id says `needs { seroni.Ids }`, and a test provides
  a known sequence.
- **A body's rules are its schema.** `@derive(std.Json, seroni.http.Described)` gives a type its schema, with the
  rules as attributes on its fields. The document shows that schema and the server checks against it, so there
  is no validator to keep in step. `Checks` is for rules that a schema cannot say.
- **Give a required field a default** (`customer: str = ""`). A member that was left out is then refused by its
  rule; without a default the answer is `INVALID_JSON`.
- **A handler waits on its own reactor.** `http.workers` is how many requests are handled at once.

## Conformance

| Vector | Runs | Differs |
|---|---|---|
| `tsid/tsid.json` | the decode cases | |
| `config/config.json`, `config/dotenv.json` | every case | |
| `migrations/outbox.json`, `outbox/outbox.json` | every case | |
| `usecase/scenarios.json` | 55 of 56 | no thread can be interrupted while it waits |
| `http/errors.json` | 74 of 76 | see the first two gaps |
| `auth/spelling.json` | segments, access tokens, sealed cookies | field tokens are not built |
| `auth/issued-before.json` | sealed cookies | field tokens are not built |
| `auth/login-failure.json` | every case | |
| `openapi/fixture.json`, `openapi/auth.json` | byte for byte | |
| `auth/mldsa-token.json` | RS256 as written | ML-DSA-65 tokens are refused with `alg` |

## Known gaps

- **A panic ends the process.** An overflow, an index out of bounds or a failed `requires` is a trap, and nothing
  can catch it. The other languages answer `500` and go on. Run more than one instance.
- **A malformed `%` escape in a path** is refused by Blood's own parser, with a plain `400` and no envelope. So is
  a body over 1 MiB (`413`).
- **A handler cannot see the caller's address.** Blood does not pass it on. Sign-in attempts are counted by
  `X-Forwarded-For`, so set `auth.proxies` to the number of proxies in front. With 0, all callers share one
  budget of 20 a minute, and one caller can use it up for everyone.
- **JSON names are said twice.** A field or variant renamed with `std.Json(rename: ..)` still has its own name in
  the document; `Described(name: ..)` exists for variants only. Do not rename fields.
- **An error status that the document does not list** is answered without a warning in the log.
- **No ML-DSA-65.** Blood does not have it. The platform must sign this application's tokens with RS256.
- **Blood's cryptography and TLS are unaudited**, TLS is 1.3 only, and it dials IPv4 only.
- Not built: operation groups, field-worker tokens, form posts, CORS, general rate limits, idempotency keys, push,
  mail, workflows, tracing, warnings about legacy setting names, dispatch job timers, pools and connection codes.
