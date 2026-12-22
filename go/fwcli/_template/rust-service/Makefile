# Sample Title. `make check` runs what CI runs; run it before every commit.
#
#   make check       module boundaries, format check, clippy (-D warnings), tests (including OpenAPI drift),
#                    CLAUDE.md check
#   make modules-check  check the module boundaries of modules.yaml (needs cargo-seroni)
#   make fmt         format all Rust sources with rustfmt
#   make lint        run clippy on all targets with warnings denied
#   make test        run all unit and integration tests
#   make sql-prepare regenerate .sqlx/ checked-SQL cache against PostgreSQL 18 (needs cargo-seroni + sqlx-cli)
#   make sql-check   verify .sqlx/ matches the migrated schema (needs cargo-seroni + sqlx-cli)
#   make openapi     regenerate web/openapi.json from the declared HTTP operations
#   make run         start the service with APP_ENV=local (logres start, then logres init --framework)
#   make sync        sync event types and roles with the Logres platform

.PHONY: check modules-check fmt fmt-check lint test sql-prepare sql-check run openapi sync rules-check

check: rules-check modules-check fmt-check lint test

modules-check:
	cargo seroni modules check

fmt:
	cargo fmt --all

fmt-check:
	cargo fmt --all --check

lint:
	cargo clippy --all-targets -- -D warnings

test:
	cargo test

sql-prepare:
	cargo seroni sql prepare

sql-check:
	cargo seroni sql check

openapi:
	cargo run -- openapi > web/openapi.json

run:
	APP_ENV=local LOGRES_ENABLED=true cargo run -- serve

sync:
	APP_ENV=local LOGRES_ENABLED=true cargo run -- sync

rules-check:
	@cmp AGENTS.md CLAUDE.md || { echo "CLAUDE.md must be a byte-identical copy of AGENTS.md"; exit 1; }
