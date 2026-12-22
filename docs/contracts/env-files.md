# Contract: configuration comes from the environment and `.env` files, not YAML

Status: owner ruling 2026-12-22: *"we did not want spring style configuration. We just wanted an
.env style."* This contract replaces the YAML files of the [core contract](core.md) section 4 with
`.env` files, moves the names of database and Redis instances into code, and adds application
defaults in code. Where the core contract, the [config and code](config-and-code.md) contract or
the [database and Redis](database-and-redis.md) contract disagree with this text, this text wins.

Implementations: Go (2026-12-22, not released). Java, TypeScript and Rust follow on the same branch. The plan is section 11. It is **breaking** in every language: a YAML
configuration file fails start-up (section 8), and the YAML instance sections are gone (section 5).

## 1. Why

- The things an application can have many of (lock stores, secret stores, HTTP clients, rate
  limiters, loops) moved into code on 2026-10-14 ([config and code](config-and-code.md)). What is
  left in configuration is a flat set of service settings, connection settings and secrets. YAML's
  structure no longer carries anything that a list of `NAME=value` lines cannot.
- The YAML files brought Spring's layering with them: a file per environment chosen by `APP_ENV`,
  a separate secrets file, nesting, and two spellings of every value (the YAML key and the
  environment variable). A deployment gives its values through the environment anyway.
- A database or Redis instance could only be created by a YAML file, because the environment is
  never scanned. Every application therefore shipped a YAML file in its image just to name its
  database `main`. Instances are now named in code (section 5), like every other named thing.
- What gives a setting its type, default, range, `required` flag, secrecy and description is its
  declaration in code. That is unchanged: a file only supplies values.

## 2. Sources, lowest to highest (replaces core contract section 4, "Sources")

1. The declaration's default.
2. The application's defaults, given in code (section 6).
3. `.env` in the configuration directory (section 3), when `APP_ENV` is `local` or `test`.
4. `.env.local` in the configuration directory, when `APP_ENV` is `local` or `test`.
5. Environment variables.
6. External stores (the platform's store, M5), unchanged.

- `APP_ENV` is still read, with the same meaning (blank or unset is `local`), and still gates
  what only a developer's machine or a test may do (`app.log.format: text`, local delivery of
  long-running jobs, and so on). It no longer selects a file: there is no file per environment.
- The configuration directory is the working directory unless the application gives another
  (Go `fw.WithConfigDir`, the other languages' equivalent). It is no longer `config/`.
- **A deployment gives its values through the environment.** The two files are a developer's
  convenience and are read only when `APP_ENV` is `local` or `test`. In any other environment a
  file that is present is ignored and named once in a `WARN` at start-up (never its content). The
  project template's `.dockerignore` excludes both files, so an image does not contain them.
- The files are configuration sources only. Reading them never sets a process environment
  variable, so a library that reads the environment itself (an AWS SDK, a proxy setting) does not
  see them.

## 3. The files

| File | Committed | Holds |
|---|---|---|
| `.env` | yes | the values a developer's machine and the tests need: local URLs, ports, switches. No secret (section 5, rule 4) |
| `.env.local` | no (in `.gitignore`) | the developer's secrets and personal overrides |
| `.env.example` | yes, optional | a commented list of every setting, written by the `config-schema` command (section 9); never read |

## 4. The format

The format is a strict subset of what dotenv tools accept, the same in every language. Vector:
`conformance/config/dotenv.json`.

1. A file is UTF-8 text. Lines end with LF or CRLF. A byte-order mark at the start is ignored.
2. A line that is empty, or whose first non-blank character is `#`, is ignored.
3. Every other line is `NAME=value`, optionally preceded by `export ` (so the file can be sourced
   by a shell). Blanks (spaces and tabs) around `NAME` and right after `=` are ignored.
4. `NAME` matches `[A-Z_][A-Z0-9_]*`. Any other name, a line without `=`, or an empty name fails.
5. **Unquoted value:** the rest of the line, with trailing blanks removed. A `#` at the start of the
   value or after a blank fails the line ("quote the value, or put the comment on a line of its
   own"): dotenv tools differ on whether it starts a comment, so the format refuses to guess
   (`A= # note` fails, and so does `COLOUR=#fff`, which is written `COLOUR="#fff"`). A `#` after any
   other character (`a#b`) is part of the value. A value that starts with `"` or `'` is quoted
   (rules 6 and 7).
6. **Single-quoted value** (`'...'`): the text between the quotes, exactly, with no escapes. The
   closing quote must be on the same line.
7. **Double-quoted value** (`"..."`): the text between the quotes, where `\\` is `\`, `\"` is `"`
   and `\n` is a line feed. Any other backslash sequence fails. The closing quote must be on the
   same line.
8. After a closing quote only blanks may follow, or blanks and then a `#` comment.
9. There is no interpolation: `$` and `${...}` are ordinary characters in every kind of value.
   There are no multi-line values.
10. A name given twice in one file fails. The same name in `.env` and `.env.local` is normal: the
    later source wins (section 2).
11. An empty value (`NAME=`, `NAME=""`, `NAME=''`) is a value: the empty text, as an empty
    environment variable is today.

Every failing line is reported (all at once, with the other configuration problems), naming the
file, the line number and the name when there is one, never the value. A name given twice is
reported at its second line. The vector gives each failure as a line and a kind: `bad-name`,
`no-equals`, `unquoted-comment`, `unclosed-quote`, `bad-escape`, `after-quote`, `duplicate`.

## 5. What a name in a file must be

The environment is still never scanned. The files are, because they belong to the application:

1. A name in a file that is the environment variable of a declared setting (core contract section
   4, "Environment variable names": the key upper-cased, `.` and `-` replaced by `_`) gives that
   setting's value. The environment variable of a legacy key ([config and code](config-and-code.md)
   section 8a) is read and warned the same way; that of a removed key (section 8 there) fails start-up
   with the place the thing moved to.
2. **A name under a declared component that is no setting fails start-up** as unknown, listing the
   declared names closest to it. A name is under a component when it starts with the component's
   environment form and `_`: `DATABASE_`, `HTTP_`, `LOGRES_`, `OBJECT_STORES_`, and the components of
   the application's own settings (`ORDERS_` when some module declares `orders.base-url`). Legacy
   components count too (`FLOWCATALYST_`). So a misspelt `DATABASE_INSTANCES_MAIN_UR` fails instead
   of being ignored.
3. **Any other name is ignored, with one `WARN` at start-up** naming the file and every such name
   (never a value), saying that it is not a setting and is not passed to the environment. So
   `AWS_PROFILE`, `HTTPS_PROXY` or an application's own switch that it reads from the environment
   itself do not stop a start; they belong in the environment (section 2, last point).
4. A name in `.env` whose setting is a secret, with a non-empty value, fails start-up: secrets go in
   `.env.local` or the environment. An empty secret is allowed, for a local database without a
   password.
5. Two keys that read one environment variable still fail start-up (core contract section 4,
   "Names and where a setting can live").
   With instances in code (section 7) every instance key is a declared key, so this is checked for
   them the same way.
6. `APP_ENV` in a file fails start-up: it decides whether the files are read, so it is read from the
   environment only.

## 6. Application defaults in code

A value that is the same in every deployment, and is not the framework's default, was written into
the YAML file in the image (an application's code on the platform, `app.shutdown.drain: 20s`). It
is now given in code:

- An application may give **defaults** for declared settings, its own or the framework's, when it
  is put together: Go `fw.WithDefaults(map[string]string{"logres.application": "fulfil-go"})`, and
  the idiom of each language. They are source 2 of section 2: above the declaration's default,
  below every file and the environment. So a deployment can still change every value.
- A default is text, parsed and range-checked like a value from a file; a bad one is a start-up
  problem naming the key and the source `application defaults`.
- A default for a key that no module declares fails start-up as unknown. A default for a secret
  fails start-up: a secret has no default anywhere (core contract section 4, "Secrets").
- This is not a code override of a service setting ([config and code](config-and-code.md)
  section 2, "Service settings have one way in"): a default is the lowest source an application
  controls, and configuration still wins over it.

## 7. Database and Redis instances are named in code (amends core contract section 2)

- The database module declares its instances by name in code. With no names given it declares one
  instance, `main`, which is the default. Go: `database.Declare(app)` is `main`;
  `database.Declare(app, database.Instances("main", "reporting"))` declares two, the first being the
  default. Redis is the same (`redisfw.Declare(app)` is `main`). The other languages follow their
  idiom with the same rule.
- Each instance's keys are ordinary declared settings: `database.instances.<name>.url`,
  `.username`, `.password` (a secret), `.pool.max`, `.pool.min-idle`, `.pool.connect-timeout`,
  `.pool.login-timeout` (where the language reads it today: not Go or Rust), `.migrate`, with the
  defaults and ranges of [config and
  code](config-and-code.md) section 3.2; and for Redis those of section 3.3. Their environment
  variables follow the usual rule: `DATABASE_INSTANCES_MAIN_URL`, `DATABASE_INSTANCES_MAIN_POOL_MAX`.
- `database.default` and `redis.default` are removed keys (section 8): the default is the first
  instance named in code.
- The instance sections of core contract section 2 (`Instances.build` reading whatever names the
  files hold, unread keys failing as unknown) are gone: an instance's keys are declared, so an
  unknown key fails by section 5, rule 2, and a missing required URL fails like any required
  setting.
- A host process that hands the module a pool it owns (Go `database.WithPool`) declares no
  configured instance unless it also names some.

## 8. YAML files fail start-up

In every environment, start-up fails when the configuration directory, or `config/` under the
working directory, holds `application.yaml`, `application-<anything>.yaml` or `secrets.local.yaml`.
The problem names the file and says where its values go: "config/application.yaml is no longer read:
move its values to .env, the defaults of the application, or the deployment's environment (`seroni
config from-yaml` converts it)". A file that is silently ignored would lose its values without a
word; a failure says so on the first start.

Keys that moved by this contract are removed keys ([config and code](config-and-code.md) section 8):

| Pattern | Now |
|---|---|
| `database.default`, `redis.default` | the first instance named in code (section 7) |

## 9. Commands

- **`config-schema`** (the declaration command of [config and code](config-and-code.md)
  section 8a, item 12) gains `--env`: every declared setting as a commented `.env` line, its
  description, type, default and legacy names in the comment, secrets left empty and marked. Its
  output is the `.env.example` of section 3.
- **`seroni config from-yaml [dir]`** (the CLI, Go) converts a YAML configuration: `application.yaml`
  and `application-local.yaml` into `.env`, `secrets.local.yaml` into `.env.local`, and any other
  `application-<env>.yaml` into a list of the environment variables that deployment must set. It
  writes keys under `database.instances.*` and `redis.instances.*` as the variables of section 7,
  says which instance names the application must now declare in code, and refuses to overwrite an
  existing file.

## 10. What does not change

- Declarations, types, value formats (a string list is comma-separated text), ranges, `required`,
  secrets as their own type, legacy keys, removed keys and claimed components (applied to the names
  in the files by section 5), the settings report and the platform's store.
- Environment variable names, and that the environment is looked up by exact name, never scanned.
- Settings for the things with many instances stay code ([config and code](config-and-code.md)).

## 11. Plan

Each step ends green in CI and is released before the next one depends on it.

1. **Contract and vectors.** This text; `conformance/config/dotenv.json` (lines in, names and values
   or the failure out, every rule of section 4); `conformance/config/config.json` rewritten for the
   sources of section 2, the name checks of section 5 (failure under a declared component, warning otherwise), application defaults, instances in code and
   the YAML-file failure; `logres-keys.json`'s sources renamed.
2. **Go** (the primary language): the parser and loader, `fw.WithDefaults`, instances in code in
   `database` and `redisfw`, the YAML-file check, `config-schema --env`, and `seroni config
   from-yaml` in the CLI. Drop `go.yaml.in/yaml/v3` from the configuration package (the module keeps
   it for `seronimodules`, which reads `modules.yaml`). The template (`go/fwcli/_template/go-service`:
   `.env`, `.env.example`, `.gitignore`, `.dockerignore`, its Dockerfile no longer copies `config/`)
   and the examples. Release a minor version.
3. **Java, TypeScript and Rust**, each with the vectors, its template and its examples, and the
   YAML dependency removed from its core configuration. Release each. TypeScript is a full peer
   and ships with the others; Rust has no users yet, so it needs no compatibility path.
4. **Docs site** (`sites/docs` in the Logres repository): the config page, the database and Redis
   page (its YAML examples become `.env` lines and code), the get-started pages and every page that
   shows `application.yaml`.
5. **Applications.** For each one: refresh the framework, run `seroni config from-yaml`, move the
   values that are the same in every deployment into application defaults (section 6), name the
   instances in code when they are not just `main`, stop copying `config/` in the Dockerfile, and
   check that the deployment's environment sets every required setting before the first deploy
   (the image no longer carries a fallback for anything).
