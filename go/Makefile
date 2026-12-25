# The Go framework's checks. Run from the repository root as `make -C go go-check` (what CI runs and
# what a commit needs), or from go/ as `make go-check`. Tools are pinned in tools/go.mod and built by
# the local Go toolchain (golangci-lint v2.14.0, NilAway, gofumpt): gofumpt through
# `go tool -modfile=tools/go.mod`, the other two built into bin/ (target tools).
#
#   go-check         everything below, in order
#   fmt              rewrite the sources with gofumpt
#   fmt-check        fail when a file is not gofumpt-formatted
#   lint             golangci-lint (.golangci.yml) on all five modules (core, flowcatalyst, ui, ui/fwui, fwcli)
#   vet              go vet with the framework's analyzers (cmd/seronivet)
#   nilaway          NilAway over the framework's packages
#   test             go test -race on all four modules (PostgreSQL and Redis come from fwtest)
#   ui-generate      templ generate in the ui and ui/fwui modules (the generated *_templ.go files are committed)
#   ui-verify        ui-generate, then fail when a generated file changed or appeared: the committed
#                    *_templ.go files are the templates' output (templ v0.3.1118, pinned by ui/go.mod and ui/fwui/go.mod)
#   ui-copy-check    prove that an application can render pages with its own copy of go/ui/kit under another import
#                    path (views.WithLook): scripts/check-ui-kit-copy.sh builds a temporary module from a copy of the kit
#                    and vets and tests it (offline when the module cache is warm)
#   sql-check        the examples' checked SQL (orders-demo, and the tickets-trial of the flowcatalyst module): schema
#                    dir, sqlc vet (db-prepare) and diff, jet code
#                    (needs sqlc v1.31.1 on PATH: go install github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1)
#   go-sync-shared   copy the shared statements, scripts and migrations from ../conformance and the
#                    Java modules into the packages that embed them
#   e2e-orders       the orders SPA's browser suite (ui/apps/orders/e2e) against the Go orders-demo with its
#                    whole admin area (the command of the flowcatalyst module, which adds the platform
#                    sections and stands up a fake platform): builds the SPA, the launcher binary into bin/, and
#                    runs Playwright through the kit (Chromium; needs the ui workspace installed). Ports 4392
#                    and 4393, so not while the Java suite runs.
#   e2e-tickets      the tickets SPA's browser suite (ui/apps/tickets/e2e, 24 tests) against the Go tickets-trial
#                    (logres/examples/tickets-trial): builds the SPA, the launcher binary into bin/, and runs
#                    Playwright through the kit. Ports 4394 and 4395, so not while the Java tickets suite runs.
#   e2e-orders-templ the Go server-rendered orders demo (ui/fwui/examples/orders-demo-templ) against the Java demo's
#                    browser check (java/examples/orders-demo-jte/e2e/browser-check.mjs, run unchanged). Builds the
#                    binary into bin/, starts it on a free 127.0.0.1 port (never 8080 or 15432), runs the check
#                    (Playwright and Chromium from the ui workspace) and stops the server by its PID.
#   template-check   generate the application template (fwcli, `fw new`) with two answer sets into temporary
#                    directories, point each at this checkout's four modules with a generated go.work, and run
#                    the generated service's own `make check` (needs sqlc on PATH; minutes)
#   template-release-check  the same with GOWORK=off: the released modules the template's go.mod names, from the
#                    module proxy, with the go.sum it carries (what `go run .../fw@vX.Y.Z new` writes)
#   rust-template-check  generate the Rust application template (`fw new --lang rust`) with three answer sets,
#                    point each at this checkout's rust/crates by path, and run the service's checks: format,
#                    clippy, and its tests with the ones that need PostgreSQL (Docker or FW_TEST_DATABASE_URL;
#                    needs cargo; minutes)
#   rust-template-git-check  the same with git dependencies on this repository at REV=<commit>: the Rust
#                    release check (docs/contracts/rust-build.md section 7.4; scripts/release-rust.sh runs it)
#   rust-template-release-check  the same with the template as written: the tag its Cargo.toml names
#   release-rust     tag and push a release of the Rust framework (rust/): BUMP=patch|minor|major|X.Y.Z (tag
#                    rust-vX.Y.Z; the first release needs BUMP=0.1.0; writes the version when the manifest does
#                    not say it yet and stops; then checks a clean pushed main, the rust workflow's success and
#                    rust-template-git-check, and asks before tagging and pushing; RELEASE_DRY_RUN=1 checks only)
#   ts-template-check  generate the TypeScript application template (`seroni new --lang ts`) with three answer
#                    sets, install each from tarballs of this checkout's ts/packages (scripts/pack-ts.sh) and
#                    run the service's checks on Bun and on Node, with the tests that need PostgreSQL (Docker
#                    or FW_TEST_DATABASE_URL; needs bun, node and the packages installed in ts/). It is the
#                    TypeScript release check too
#   ts-template-release-check  the same with the template as written: the release its package.json names
#   blood-template-check  generate the application template of the experimental Blood port (`seroni new --lang
#                    blood`) with three answer sets, take the packages from this checkout's commit, and run the
#                    service's own `make check` (needs blood, and Docker or SERONI_TEST_DATABASE_URL)
#   blood-template-release-check  the same with the template as written: the commit its package.blood names
#   release-ts       tag a release of the TypeScript framework (ts/) and create the GitHub release with its
#                    tarballs: BUMP=patch|minor|major|X.Y.Z (tag ts-vX.Y.Z; the first release needs BUMP=0.1.0;
#                    writes the version when the packages do not say it yet and stops; then checks a clean
#                    pushed main, the ts workflow's success and ts-template-check, and asks before tagging,
#                    pushing and releasing; RELEASE_DRY_RUN=1 checks and packs only)
#   template-edit    write the template as a service with its own tokens into DIR=<directory>, to change it there
#                    (make generate, make check); template-save DIR=<directory> copies it back
#   release-go       tag and push a release of the core module (seroni.logres.io/go): BUMP=patch|
#                    minor|major|X.Y.Z (tag go/vX.Y.Z; the first release needs an explicit BUMP=0.1.0; checks a
#                    clean main, no replace and no nested framework module in go.mod, build and tests, then asks
#                    before tagging and pushing; RELEASE_DRY_RUN=1 checks only)
#   release-go-ui    tag and push a release of the go/ui module: BUMP=patch|minor|major|X.Y.Z (tag go/ui/vX.Y.Z;
#                    checks a clean main, no replace and no framework require in ui/go.mod, ui-verify and the
#                    module's tests, then asks before tagging and pushing; RELEASE_DRY_RUN=1 checks only)
#   release-go-logres  tag and push a release of the go/logres module: BUMP=patch|minor|major|X.Y.Z
#                    (tag go/logres/vX.Y.Z; checks a clean main, that go.mod requires a released core
#                    version, and build, vet and tests as a consumer sees the module (its replace stripped),
#                    then asks before tagging and pushing; RELEASE_DRY_RUN=1 checks only)
#   release-go-fwui  tag and push a release of the go/ui/fwui module: BUMP=patch|minor|major|X.Y.Z (tag
#                    go/ui/fwui/vX.Y.Z; the first release needs BUMP=0.1.0; checks a clean main, that go.mod
#                    requires released core and go/ui versions neither of which changed since, and build, vet
#                    and tests as a consumer sees the module (its replaces stripped), then asks before
#                    tagging and pushing; RELEASE_DRY_RUN=1 checks only)
#   release-go-fwcli tag and push a release of the go/fwcli module (the fw command and the template):
#                    BUMP=patch|minor|major|X.Y.Z (tag go/fwcli/vX.Y.Z; the first release needs BUMP=0.1.0;
#                    checks a clean main, that the template requires released framework versions, fwcli's
#                    build, vet and tests and template-release-check, then asks before tagging and pushing;
#                    RELEASE_DRY_RUN=1 checks only)
#   tools            build golangci-lint and NilAway (pinned in tools/go.mod) into bin/
#   fc-modfile       with FCSDK=<path> set, write logres/go.local.work and go.local.mod (not committed):
#                    a replace of the fcsdk module by that checkout, to develop against unreleased fcsdk
#                    (FCSDK=$(HOME)/Developer/flowcatalyst-go/pkg/fcsdk). By default FCSDK is empty and the
#                    flowcatalyst module builds from the released fcsdk in go.mod, as a consumer would.
#   fc-tidy          go mod tidy of the flowcatalyst module against the released fcsdk (a local checkout is
#                    ignored; bump the version in go.mod first)

GO ?= go
TOOL := $(GO) tool -modfile=$(CURDIR)/tools/go.mod
MODULE := seroni.logres.io/go

# A checkout of the platform repository's fcsdk module, for developing against unreleased fcsdk only (never
# committed as a replace). Empty by default: go.mod's released version is used.
FCSDK ?=
# Run a command in the flowcatalyst module, with the fcsdk checkout when there is one.
# (a workspace file, not -modfile: golangci-lint and NilAway fail under GOFLAGS=-modfile, and go tool -modfile
# cannot run in a workspace, so they are built into bin/ first.)
FC = cd logres && if [ -f go.local.work ]; then export GOWORK=$(CURDIR)/logres/go.local.work; fi;
# Run a command in the ui module (go/ui: templ + Datastar server-rendered UI; its own go.mod, so templ,
# goldmark, bluemonday and brotli stay out of the core module; it depends on no framework module).
UI = cd ui &&
# Run a command in the fwui module (go/ui/fwui: the wiring of the ui module into the core module's fw and
# httpfw, and the orders-demo-templ example; its own go.mod, so go/ui stays free of the core module).
FWUI = cd ui/fwui &&
# Run a command in the fwcli module (go/fwcli: the fw command and the application template; its own go.mod,
# standard library only, so it never enters an application's module graph).
FWCLI = cd fwcli && GOWORK=off
# The template's own tokens (fwcli/names.go, sample): template-edit writes the template back out as a service.
TEMPLATE_ANSWERS = --module example.com/sample/service --app sample-app --title "Sample Title" --aggregate sample-item --plural sample-items --subdomain sample-domain --port 18091
LINT := $(CURDIR)/bin/golangci-lint
NILAWAY := $(CURDIR)/bin/nilaway

.PHONY: release-ts blood-template-check blood-template-release-check ts-template-check ts-template-release-check release-go release-go-ui release-go-logres release-go-fwui release-go-fwcli release-rust rust-template-check rust-template-git-check rust-template-release-check template-check template-release-check template-edit template-save e2e-orders e2e-orders-templ e2e-tickets go-check fmt fmt-check lint vet nilaway test sql-check go-sync-shared fc-modfile fc-tidy tools ui-generate ui-verify ui-copy-check

go-check: fc-modfile fmt-check lint vet nilaway test sql-check ui-verify ui-copy-check template-check

# The pinned tools (tools/go.mod), built by the local Go into bin/.
tools:
	$(GO) build -modfile=$(CURDIR)/tools/go.mod -o bin/golangci-lint github.com/golangci/golangci-lint/v2/cmd/golangci-lint
	$(GO) build -modfile=$(CURDIR)/tools/go.mod -o bin/nilaway go.uber.org/nilaway/cmd/nilaway

fc-modfile:
	@rm -f logres/go.local.mod logres/go.local.sum logres/go.local.work
	@if [ -n "$(FCSDK)" ]; then \
	  test -d "$(FCSDK)" || { echo "FCSDK=$(FCSDK) is not a directory"; exit 1; }; \
	  printf 'go 1.27\n\nuse .\n\nreplace github.com/logres-io/go-sdk => %s\n' "$(abspath $(FCSDK))" > logres/go.local.work; \
	  echo "note: flowcatalyst builds against the fcsdk checkout $(abspath $(FCSDK))"; \
	fi

fc-tidy:
	cd logres && GOWORK=off go mod tidy

fmt:
	$(TOOL) gofumpt -w $$(find . -name '*.go' -not -name '*_templ.go' -not -path './tools/*' -not -path '*/testdata/*' -not -path '*/internal/jet/*' -not -path './fwcli/_template/*')

fmt-check:
	@out=$$($(TOOL) gofumpt -l $$(find . -name '*.go' -not -name '*_templ.go' -not -path './tools/*' -not -path '*/testdata/*' -not -path '*/internal/jet/*' -not -path './fwcli/_template/*')); \
	if [ -n "$$out" ]; then echo "not gofumpt-formatted (run make -C go fmt):"; echo "$$out"; exit 1; fi

lint: fc-modfile tools
	$(LINT) run ./...
	$(FC) $(LINT) run --config ../.golangci.yml ./...
	$(UI) $(LINT) run --config ../.golangci.yml ./...
	$(FWUI) $(LINT) run --config ../../.golangci.yml ./...
	$(FWCLI) $(LINT) run --config ../.golangci.yml ./...

vet: fc-modfile
	$(GO) build -o bin/seronivet ./cmd/seronivet
	$(GO) vet -vettool=$(CURDIR)/bin/seronivet ./...
	$(FC) $(GO) vet -vettool=$(CURDIR)/bin/seronivet ./...
	$(UI) $(GO) vet -vettool=$(CURDIR)/bin/seronivet ./...
	$(FWUI) $(GO) vet -vettool=$(CURDIR)/bin/seronivet ./...
	$(FWCLI) $(GO) vet -vettool=$(CURDIR)/bin/seronivet ./...

nilaway: fc-modfile tools
	$(NILAWAY) -include-pkgs=$(MODULE) ./...
	$(FC) $(NILAWAY) -include-pkgs=$(MODULE)/logres ./...
	$(UI) $(NILAWAY) -include-pkgs=$(MODULE)/ui ./...
	$(FWUI) $(NILAWAY) -include-pkgs=$(MODULE)/ui/fwui ./...
	$(FWCLI) $(NILAWAY) -include-pkgs=$(MODULE)/fwcli ./...

test: fc-modfile
	$(GO) test -race -count=1 ./...
	$(FC) $(GO) test -race -count=1 ./...
	$(UI) $(GO) test -race -count=1 ./...
	$(FWUI) $(GO) test -race -count=1 ./...
	$(FWCLI) $(GO) test -race -count=1 ./...
	cd mcp/interop && $(GO) test -race -count=1 ./... # the MCP endpoint against the official SDK's client; a module of its own

sql-check:
	cd examples/orders-demo && $(GO) run ./tools/fwsql check
	$(FC) cd examples/tickets-trial && $(GO) run ./tools/fwsql check

# The application template (contract docs/contracts/application-template.md section 11).
template-check:
	$(FWCLI) FW_TEMPLATE_CHECK=worktree $(GO) test -count=1 -timeout 40m -run TestTheGeneratedServicePassesItsOwnCheck .

template-release-check:
	$(FWCLI) FW_TEMPLATE_CHECK=release $(GO) test -count=1 -timeout 40m -run TestTheGeneratedServicePassesItsOwnCheck .

rust-template-check:
	$(FWCLI) FW_TEMPLATE_CHECK=worktree $(GO) test -count=1 -timeout 60m -run TestRustTemplateCheck .

rust-template-git-check:
	@[ -n "$(REV)" ] || { echo "usage: make -C go rust-template-git-check REV=<commit>"; exit 2; }
	$(FWCLI) FW_TEMPLATE_CHECK=git FW_RUST_GIT_REV=$(REV) $(GO) test -count=1 -timeout 60m -run TestRustTemplateCheck .

rust-template-release-check:
	$(FWCLI) FW_TEMPLATE_CHECK=release $(GO) test -count=1 -timeout 60m -run TestRustTemplateCheck .

ts-template-check:
	$(FWCLI) FW_TEMPLATE_CHECK=worktree $(GO) test -count=1 -timeout 30m -run TestTSTemplateCheck .

# With the packages of this checkout's commit: commit first.
blood-template-check:
	$(FWCLI) FW_TEMPLATE_CHECK=worktree $(GO) test -count=1 -timeout 30m -run TestBloodTemplateCheck .

blood-template-release-check:
	$(FWCLI) FW_TEMPLATE_CHECK=release $(GO) test -count=1 -timeout 30m -run TestBloodTemplateCheck .

ts-template-release-check:
	$(FWCLI) FW_TEMPLATE_CHECK=release $(GO) test -count=1 -timeout 30m -run TestTSTemplateCheck .

template-edit:
	@[ -n "$(DIR)" ] || { echo "usage: make -C go template-edit DIR=<new directory>"; exit 2; }
	$(FWCLI) $(GO) run ./cmd/seroni new $(abspath $(DIR)) $(TEMPLATE_ANSWERS)

template-save:
	@[ -n "$(DIR)" ] || { echo "usage: make -C go template-save DIR=<directory written by template-edit>"; exit 2; }
	sh fwcli/template-save.sh $(abspath $(DIR))

ui-copy-check:
	@../scripts/check-ui-kit-copy.sh

go-sync-shared:
	@sh internal/conformance/sync-shared.sh

ui-generate:
	$(UI) $(GO) tool templ generate
	$(FWUI) $(GO) tool templ generate

# The committed *_templ.go files must be exactly what templ generates from the .templ files.
ui-verify:
	@tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; mkdir "$$tmp/old" "$$tmp/new"; \
	(cd ui && find . -name '*_templ.go' | sort | tar -cf - -T -) | (cd "$$tmp/old" && tar -xf -); \
	($(UI) $(GO) tool templ generate >/dev/null); ($(FWUI) $(GO) tool templ generate >/dev/null); \
	(cd ui && find . -name '*_templ.go' | sort | tar -cf - -T -) | (cd "$$tmp/new" && tar -xf -); \
	if ! diff -rq "$$tmp/old" "$$tmp/new"; then echo "generated templ files are stale (run make -C go ui-generate and commit them)"; exit 1; fi; \
	echo "ui-verify: the generated templ files are current"

e2e-orders:
	cd ../ui/apps/orders && npx --no-install vite build
	$(FC) $(GO) build -o $(CURDIR)/bin/orders-demo ./examples/orders-demo
	cd ../ui/apps/orders && ORDERS_E2E_BINARY=$(CURDIR)/bin/orders-demo node node_modules/@seroni/nuxt-ui/src/e2e/cli.ts playwright test --config ../../../go/examples/orders-demo/e2e/playwright.config.ts

e2e-tickets:
	cd ../ui/apps/tickets && npx --no-install vite build
	$(FC) $(GO) build -o $(CURDIR)/bin/tickets-trial ./examples/tickets-trial
	cd ../ui/apps/tickets && TICKETS_E2E_BINARY=$(CURDIR)/bin/tickets-trial node node_modules/@seroni/nuxt-ui/src/e2e/cli.ts playwright test --config ../../../go/logres/examples/tickets-trial/e2e/playwright.config.ts

e2e-orders-templ:
	$(FWUI) $(GO) build -o $(CURDIR)/bin/orders-demo-templ ./examples/orders-demo-templ
	@port=$$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"); \
	case "$$port" in 8080|15432|"") echo "e2e-orders-templ: no usable free port ($$port)"; exit 1;; esac; \
	bin/orders-demo-templ serve --port $$port >bin/orders-demo-templ.log 2>&1 & pid=$$!; \
	i=0; until curl -fs "http://127.0.0.1:$$port/health/live" >/dev/null 2>&1; do \
	  i=$$((i+1)); if [ $$i -gt 100 ] || ! kill -0 $$pid 2>/dev/null; then echo "e2e-orders-templ: the demo did not start (bin/orders-demo-templ.log)"; kill $$pid 2>/dev/null; exit 1; fi; sleep 0.1; \
	done; \
	BASE_URL=http://127.0.0.1:$$port node ../java/examples/orders-demo-jte/e2e/browser-check.mjs; status=$$?; \
	kill $$pid 2>/dev/null; wait $$pid 2>/dev/null; \
	exit $$status

release-go:
	@[ -n "$(BUMP)" ] || { echo "usage: make -C go release-go BUMP=patch|minor|major|X.Y.Z (the first release: BUMP=0.1.0)"; exit 2; }
	@../scripts/release-go.sh "$(BUMP)"

release-go-ui:
	@[ -n "$(BUMP)" ] || { echo "usage: make -C go release-go-ui BUMP=patch|minor|major|X.Y.Z"; exit 2; }
	@../scripts/release-go-ui.sh "$(BUMP)"

release-go-logres:
	@[ -n "$(BUMP)" ] || { echo "usage: make -C go release-go-logres BUMP=patch|minor|major|X.Y.Z (the first release: BUMP=0.1.0)"; exit 2; }
	@../scripts/release-go-logres.sh "$(BUMP)"

release-go-fwui:
	@[ -n "$(BUMP)" ] || { echo "usage: make -C go release-go-fwui BUMP=patch|minor|major|X.Y.Z (the first release: BUMP=0.1.0)"; exit 2; }
	@../scripts/release-go-fwui.sh "$(BUMP)"

release-go-fwcli:
	@[ -n "$(BUMP)" ] || { echo "usage: make -C go release-go-fwcli BUMP=patch|minor|major|X.Y.Z (the first release: BUMP=0.1.0)"; exit 2; }
	@../scripts/release-go-fwcli.sh "$(BUMP)"

release-rust:
	@[ -n "$(BUMP)" ] || { echo "usage: make -C go release-rust BUMP=patch|minor|major|X.Y.Z (the first release: BUMP=0.1.0)"; exit 2; }
	@../scripts/release-rust.sh "$(BUMP)"

release-ts:
	@[ -n "$(BUMP)" ] || { echo "usage: make -C go release-ts BUMP=patch|minor|major|X.Y.Z (the first release: BUMP=0.1.0)"; exit 2; }
	@../scripts/release-ts.sh "$(BUMP)"
