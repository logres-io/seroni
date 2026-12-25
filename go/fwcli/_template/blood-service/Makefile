# Sample Title. `make check` is what CI runs: run it before every commit.
#
#   make check     compiles, tests, and compares CLAUDE.md with AGENTS.md
#   make test      the tests, with a PostgreSQL 18 in Docker, or the one of SERONI_TEST_DATABASE_URL
#   make openapi   writes web/openapi.json again, after a change of a route
#   make build     builds bin/sample-app
#   make run       starts the service with APP_ENV=local, after `logres start` and `logres init --framework`
#   make sync      sends the event types, the roles and the connection to the platform
#   make relay     sends what the service wrote to its outbox to the platform on this machine, until it is stopped
#   make lock      writes package.lock again, after a change of package.blood

DATABASE = sample-app-test-database
PORT = 55432

.PHONY: check fetch compile test openapi build run sync relay lock rules-check

check: rules-check compile test

# The packages of package.lock. A machine that has them already is done at once.
fetch:
	blood pkg fetch

compile: fetch
	blood check --all-errors

test: fetch
ifdef SERONI_TEST_DATABASE_URL
	blood test --timeout 60
else
	@docker run -d --rm --name $(DATABASE) -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:$(PORT):5432 postgres:18-alpine >/dev/null
	@trap 'docker stop -t 1 $(DATABASE) >/dev/null' EXIT; \
	for i in $$(seq 60); do docker exec $(DATABASE) pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 0.5; done; \
	SERONI_TEST_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:$(PORT)/postgres?sslmode=disable' blood test --timeout 60
endif

build: fetch
	@mkdir -p bin
	blood build sample_app.main -o bin/sample-app

openapi: build
	./bin/sample-app openapi --out web/openapi.json

run: build
	APP_ENV=local ./bin/sample-app

sync: build
	APP_ENV=local ./bin/sample-app sync

# On an environment the platform's operator runs it. Here it takes its settings from .env.local.
relay:
	@set -a; . ./.env.local; set +a; \
	exec logres outbox --init-schema=false --target-url "$$LOGRES_BASE_URL" --client-id "$$LOGRES_CLIENT_ID" \
		--source-db-url "postgresql://$$DATABASE_INSTANCES_MAIN_USERNAME:$$DATABASE_INSTANCES_MAIN_PASSWORD@$${DATABASE_INSTANCES_MAIN_URL#jdbc:postgresql://}?sslmode=disable"

lock:
	blood pkg lock

rules-check:
	@cmp AGENTS.md CLAUDE.md || { echo "CLAUDE.md must be a copy of AGENTS.md"; exit 1; }
