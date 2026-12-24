# Sample Title. `make check` runs what CI runs; run it before every commit.
#
#   make check      formatting, lint, vet with the framework's analyzers, the module boundaries
#                   (modules.yaml), NilAway, the tests, the checked SQL, and that the generated files and CLAUDE.md are current
#   make generate   after a query, a template, a setting or an operation changed: .env.example, sqlc, templ, the OpenAPI document
#   make fmt        gofumpt and goimports
#   make run        the service with APP_ENV=local and the platform on (logres start, then logres init --framework: README.md)
#
# The tools are pinned: golangci-lint, NilAway and gofumpt in tools/lint/go.mod; templ, seronivet and
# seronimodules in go.mod (the last two from the framework version the service requires). sqlc must be on PATH, at the
# version CI installs.

GO ?= go
# GOWORK=off: the pinned tools are a module of their own, and go tool -modfile does not run in a workspace.
LINT_TOOLS := GOWORK=off $(GO) tool -modfile=$(CURDIR)/tools/lint/go.mod
GOFILES = $$(find . -name '*.go' -not -name '*_templ.go' -not -path '*/internal/dbq/*' -not -path './tools/lint/*')
TEMPL_SUM = find . -name '*_templ.go' -not -path './tools/*' | LC_ALL=C sort | xargs cat | cksum

.PHONY: check fmt fmt-check lint vet modules nilaway test sql-check generate templ-check rules-check env-check run tools

check: fmt-check lint vet modules nilaway test sql-check templ-check rules-check env-check

tools:
	GOWORK=off $(GO) build -modfile=$(CURDIR)/tools/lint/go.mod -o bin/golangci-lint github.com/golangci/golangci-lint/v2/cmd/golangci-lint
	GOWORK=off $(GO) build -modfile=$(CURDIR)/tools/lint/go.mod -o bin/nilaway go.uber.org/nilaway/cmd/nilaway
	$(GO) build -o bin/seronivet seroni.logres.io/go/cmd/seronivet
	$(GO) build -o bin/seronimodules seroni.logres.io/go/cmd/seronimodules

fmt: tools
	$(LINT_TOOLS) gofumpt -w $(GOFILES)
	bin/golangci-lint fmt ./...

fmt-check:
	@out=$$($(LINT_TOOLS) gofumpt -l $(GOFILES)); \
	if [ -n "$$out" ]; then echo "not gofumpt-formatted (run make fmt):"; echo "$$out"; exit 1; fi

lint: tools
	bin/golangci-lint run ./...

vet: tools
	$(GO) vet -vettool=$(CURDIR)/bin/seronivet ./...

# Which package may import which, and which owns which table: modules.yaml.
modules: tools
	bin/seronimodules check

nilaway: tools
	bin/nilaway -include-pkgs=example.com/sample/service ./...

test:
	$(GO) test -race -count=1 ./...

sql-check:
	$(GO) run ./tools/fwsql check

generate:
	$(GO) run . config-schema --env > .env.example
	$(GO) run ./tools/fwsql generate
	$(GO) tool templ generate
	$(GO) run . openapi --out web/openapi.json

# templ's output must be current (sqlc's is checked by sql-check, the OpenAPI document by a test).
templ-check:
	@before=$$($(TEMPL_SUM)); $(GO) tool templ generate >/dev/null 2>&1; after=$$($(TEMPL_SUM)); \
	if [ "$$before" != "$$after" ]; then echo "the *_templ.go files were stale: they are regenerated now, commit them"; exit 1; fi

rules-check:
	@cmp AGENTS.md CLAUDE.md || { echo "CLAUDE.md must be a byte-identical copy of AGENTS.md"; exit 1; }

# .env.example lists every setting: `make generate` rewrites it.
env-check:
	@$(GO) run . config-schema --env | cmp - .env.example || { echo ".env.example is stale: run make generate"; exit 1; }

run:
	APP_ENV=local LOGRES_ENABLED=true $(GO) run .
