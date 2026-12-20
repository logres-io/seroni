# The TypeScript framework's browser checks of the orders application (the Go counterparts are
# go/Makefile's e2e-orders and e2e-orders-templ). Needs `bun install` in ts/ and `pnpm install
# --frozen-lockfile` in ui/; the server-rendered check also needs Playwright's Chromium (cached).
#
#   e2e-orders-templ  the TS server-rendered orders demo (examples/orders-demo-ui) against the Java demo's
#                     browser check (java/examples/orders-demo-jte/e2e/browser-check.mjs, run unchanged)
#
# There is no e2e-orders yet (the SPA's Playwright suite against the TS orders demo): the demo has no
# launcher, no SPA serving, no control endpoints, no platform fake and no admin API.
.PHONY: e2e-orders-templ

e2e-orders-templ:
	@port=$$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"); \
	case "$$port" in 8080|15432|"") echo "e2e-orders-templ: no usable free port ($$port)"; exit 1;; esac; \
	(cd examples/orders-demo-ui && exec node src/main.ts serve --port $$port) & pid=$$!; \
	i=0; until curl -fs "http://127.0.0.1:$$port/health/live" >/dev/null 2>&1; do \
	  i=$$((i+1)); if [ $$i -gt 100 ] || ! kill -0 $$pid 2>/dev/null; then echo "e2e-orders-templ: the demo did not start"; kill $$pid 2>/dev/null; exit 1; fi; sleep 0.1; \
	done; \
	BASE_URL=http://127.0.0.1:$$port node ../java/examples/orders-demo-jte/e2e/browser-check.mjs; status=$$?; \
	kill $$pid 2>/dev/null; wait $$pid 2>/dev/null; \
	exit $$status
