# Seroni on Blood

Experimental. Built on Blood 0.0.19, which is a pre-alpha: do not run it in production.

| Package | What it holds |
|---|---|
| `core` (`seroni`) | ids, errors, the request context |
| `config` (`seroni.config`) | declared settings, `.env` files, every problem at once |
| `data` (`seroni.data`) | use cases, the runner, the outbox, migrations; PostgreSQL |
| `http` (`seroni.http`) | routes with their access rule, strict bodies, the error envelope, the server |
| `auth` (`seroni.auth`) | the platform's access tokens, RS256 |
| `examples/orders` | a small service with all of it |

## Run it

```sh
blood check
blood test                # the data tests need PostgreSQL: SERONI_TEST_DATABASE_URL
blood build orders.main -o ./orders-service
```

The example needs `DATABASE_INSTANCES_MAIN_URL` (in `.env.local` or the environment) and `AUTH_ISSUER`.

## How it differs from the other languages

- **A use case is pure.** A Blood trait cannot reach the outside world, so `load` returns statements and
  `execute` returns a plan. Only the runner touches the database, and a rule is tested without one.
- **Reads belong to the load step.** `execute` cannot read anything more.
- **Dependencies are in the signature.** Code that makes an id says `needs { seroni.Ids }`, and a test provides
  a known sequence.
- **A handler waits on its own reactor.** `http.workers` is how many requests are handled at once.

## Conformance

| Vector | Runs | Differs |
|---|---|---|
| `tsid/tsid.json` | the decode cases | |
| `config/config.json`, `config/dotenv.json` | every case | |
| `migrations/outbox.json`, `outbox/outbox.json` | every case | |
| `usecase/scenarios.json` | 55 of 56 | no thread can be interrupted while it waits |
| `http/errors.json` | 74 of 76 | see the first two gaps |
| `auth/spelling.json` | segments and access tokens | field tokens and sealed cookies are not built |
| `auth/mldsa-token.json` | RS256 as written | ML-DSA-65 tokens are refused with `alg` |

## Known gaps

- **A panic ends the process.** An overflow, an index out of bounds or a failed `requires` is a trap, and nothing
  can catch it. The other languages answer `500` and go on. Run more than one instance.
- **A malformed `%` escape in a path** is refused by Blood's own parser, with a plain `400` and no envelope. So is
  a body over 1 MiB (`413`).
- **No ML-DSA-65.** Blood does not have it. The platform must sign this application's tokens with RS256.
- **Blood's cryptography and TLS are unaudited**, TLS is 1.3 only, and it dials IPv4 only.
- Not built: browser login and sessions, field-worker tokens, OpenAPI, CORS, rate limits, idempotency keys, push,
  mail, workflows, tracing, warnings about legacy setting names, dispatch job timers, pools and connection codes.
