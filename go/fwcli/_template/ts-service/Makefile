# Sample Title. `make check` runs what CI runs; run it before every commit.
#
#   make install     install the dependencies and write bun.lock (commit it)
#   make check       CLAUDE.md check, lint, tests (including OpenAPI drift and the checked SQL)
#   make lint        type-check the sources and the tests, check the framework's rules (seroni-lint) and the
#                    module boundaries of modules.yaml (seroni-lint modules)
#   make test        run all unit and integration tests (Docker, or FW_TEST_DATABASE_URL)
#   make sql-check   verify every SQL query against the migrated schema on PostgreSQL 18 (in make test too)
#   make openapi     regenerate web/openapi.json from the declared HTTP operations
#   make run         start the service with APP_ENV=local (logres start, then logres init --framework)
#   make sync        sync event types and roles with the Logres platform
#   make cookie-key  print a new key for AUTH_COOKIE_KEYS
#
# The service runs on Bun (the default) and on Node 24 or later, which strips the types itself:
# add RUNTIME=node to any of these (make test RUNTIME=node). Bun installs the packages for both.

RUNTIME ?= bun
COOKIE_KEY_FILE := .cookie-keys.local

ifeq ($(RUNTIME),node)
TEST := node --test
else
# The hook that starts PostgreSQL and migrates it may take longer than Bun's five seconds.
TEST := $(RUNTIME) test --timeout 60000
endif

.PHONY: check install lint test sql-check openapi run sync cookie-key rules-check

check: rules-check lint test

install:
	bun install

lint:
	$(RUNTIME) node_modules/@seroni/lint/dist/cli.js
	$(RUNTIME) node_modules/@seroni/lint/dist/cli.js modules

test:
	$(TEST) ./test/*.test.ts

sql-check:
	$(TEST) ./test/sql.test.ts

openapi:
	$(RUNTIME) src/main.ts openapi --out web/openapi.json

# AUTH_COOKIE_KEYS seals the cookie of a sign-in in progress. This machine's key is made once.
run: $(COOKIE_KEY_FILE)
	APP_ENV=local LOGRES_ENABLED=true AUTH_COOKIE_KEYS="$${AUTH_COOKIE_KEYS:-$$(cat $(COOKIE_KEY_FILE))}" $(RUNTIME) src/main.ts serve

sync: $(COOKIE_KEY_FILE)
	APP_ENV=local LOGRES_ENABLED=true AUTH_COOKIE_KEYS="$${AUTH_COOKIE_KEYS:-$$(cat $(COOKIE_KEY_FILE))}" $(RUNTIME) src/main.ts sync

cookie-key:
	@$(RUNTIME) -e 'console.log("k1:" + require("node:crypto").randomBytes(32).toString("base64url"))'

$(COOKIE_KEY_FILE):
	@umask 077 && key="$$($(MAKE) --no-print-directory cookie-key)" && printf '%s\n' "$$key" > $@

rules-check:
	@cmp AGENTS.md CLAUDE.md || { echo "CLAUDE.md must be a byte-identical copy of AGENTS.md"; exit 1; }
