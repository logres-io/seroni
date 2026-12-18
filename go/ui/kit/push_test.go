package kit

import (
	"strings"
	"testing"
)

func pushProps() PushListenerProps {
	return PushListenerProps{ID: "live", Gateway: "https://platform.example.com/api", Topics: []string{"orders:board"}, TicketURL: "/ui/push/ticket", Refresh: "/orders"}
}

// push-listener.md, Checks: the gateway is an https origin and path segments, nothing else.
func TestPushGatewayOrigin(t *testing.T) {
	accepted := map[string]string{
		"https://platform.example.com/api":              "https://platform.example.com",
		"https://platform.example.com":                  "https://platform.example.com",
		"https://platform.example.com:8443/api":         "https://platform.example.com:8443",
		"https://platform.example.com:65535":            "https://platform.example.com:65535",
		"https://localhost:8443/api":                    "https://localhost:8443",
		"https://logres.example.com/tenants/acme_1/api": "https://logres.example.com",
		"https://xn--bcher-kva.example/api":             "https://xn--bcher-kva.example",
		"https://10.0.0.1/api":                          "https://10.0.0.1",
	}
	for in, want := range accepted {
		if got, ok := PushGatewayOrigin(in); !ok || got != want {
			t.Errorf("PushGatewayOrigin(%q) = %q, %v, want %q", in, got, ok, want)
		}
		if got := PushGateway(in); got != in {
			t.Errorf("PushGateway(%q) = %q", in, got)
		}
	}
	refused := []string{
		"", "/api", "platform.example.com/api", "//platform.example.com/api",
		"http://platform.example.com/api", "http://localhost:8080/api", "wss://platform.example.com/api",
		"https://", "https:///api", "https://*.example.com/api", "https://Platform.example.com/api", "HTTPS://platform.example.com/api",
		"https://platform.example.com/", "https://platform.example.com/api/", "https://platform.example.com//api",
		"https://platform.example.com/api?x=1", "https://platform.example.com/api#x", "https://platform.example.com/a.b",
		"https://platform.example.com/a b", "https://platform.example.com/a%20b", "https://platform.example.com/api;x",
		"https://user@platform.example.com/api", "https://user:pw@platform.example.com/api",
		"https://platform.example.com:0/api", "https://platform.example.com:65536/api", "https://platform.example.com:99999/api",
		"https://platform.example.com:/api", "https://platform.example.com:80a/api", "https://platform..example.com/api",
		"https://.example.com/api", "https://platform.example.com./api", "https://[::1]/api",
		"https://platform.example.com/api https://evil.example", "https://platform.example.com/api'; script-src *",
		" https://platform.example.com/api", "https://platform.example.com/api\n",
	}
	for _, in := range refused {
		if got, ok := PushGatewayOrigin(in); ok {
			t.Errorf("PushGatewayOrigin(%q) = %q: accepted", in, got)
		}
		assertPanics(t, "PushGateway "+in, "invalid push gateway", func() { PushGateway(in) })
	}
}

// push-listener.md, Checks: a topic is a concrete push topic, never a pattern.
func TestValidPushTopic(t *testing.T) {
	for _, ok := range []string{"orders:board", "orders:order:ord_0ABC", "fulfil-go:store:12:dock", "a:B", "orders:a.b_c-D9", "orders:" + strings.Repeat("a", 248)} {
		if !ValidPushTopic(ok) {
			t.Errorf("ValidPushTopic(%q) = false", ok)
		}
	}
	for _, bad := range []string{
		"", "orders", "orders:", ":board", "orders::board", "orders:board:", "Orders:board", "9orders:board", "or_ders:board",
		"orders:{client}", "orders:*", "orders:a b", "orders:a/b", "orders:a,b", "orders:a\"b", "orders:é", "orders:board ", " orders:board",
		"orders:board orders:other", "orders:" + strings.Repeat("a", 249),
	} {
		if ValidPushTopic(bad) {
			t.Errorf("ValidPushTopic(%q) = true", bad)
		}
	}
}

// push-listener.md, Checks: the event's name becomes the key of a Datastar attribute.
func TestPushEventName(t *testing.T) {
	for _, ok := range []string{"fc-push", "orders-changed", "a-b-c9", "x-1"} {
		if got := PushEvent(ok); got != ok {
			t.Errorf("PushEvent(%q) = %q", ok, got)
		}
	}
	for _, bad := range []string{
		"", "click", "push", "Fc-push", "fc_push", "fc-", "-push", "fc--push", "fc-push-", "9fc-push", "fc push", "fc:push", "fc-push__window",
		"fc-push.once", "datastar-fetch", "datastar-x", `fc-push" onclick="x`, "fc-push=1", strings.Repeat("a", 60) + "-push",
	} {
		assertPanics(t, "PushEvent "+bad, "invalid push event name", func() { PushEvent(bad) })
	}
}

// Every value of the element is checked before anything is written (contract section 3 rule 4).
func TestPushListenerRefusesWhatItCannotWriteSafely(t *testing.T) {
	out := render(t, PushListener(pushProps()), nil)
	if want := `<fc-push id="live" hidden data-gateway="https://platform.example.com/api" data-topics="orders:board" data-ticket-url="/ui/push/ticket" data-event="fc-push" data-on:fc-push="@get(el.dataset.refreshUrl)" data-refresh-url="/orders"></fc-push>`; out != want {
		t.Errorf("push listener:\n got %s\nwant %s", out, want)
	}
	cases := map[string]struct {
		edit func(*PushListenerProps)
		rule string
	}{
		"no id":                  {func(p *PushListenerProps) { p.ID = "" }, "invalid element id"},
		"id":                     {func(p *PushListenerProps) { p.ID = "a b" }, "invalid element id"},
		"no gateway":             {func(p *PushListenerProps) { p.Gateway = "" }, "invalid push gateway"},
		"plain http":             {func(p *PushListenerProps) { p.Gateway = "http://platform.example.com/api" }, "invalid push gateway"},
		"no topics":              {func(p *PushListenerProps) { p.Topics = nil }, "names 1 to 100 topics"},
		"too many topics":        {func(p *PushListenerProps) { p.Topics = manyTopics(MaxPushTopics + 1) }, "names 1 to 100 topics"},
		"a pattern":              {func(p *PushListenerProps) { p.Topics = []string{"orders:client:{client}"} }, "invalid push topic"},
		"a topic with a space":   {func(p *PushListenerProps) { p.Topics = []string{"orders:a b"} }, "invalid push topic"},
		"a topic twice":          {func(p *PushListenerProps) { p.Topics = []string{"orders:a", "orders:b", "orders:a"} }, "named twice"},
		"no ticket path":         {func(p *PushListenerProps) { p.TicketURL = "" }, "invalid path"},
		"a remote ticket":        {func(p *PushListenerProps) { p.TicketURL = "https://evil.example/ticket" }, "invalid path"},
		"a // ticket":            {func(p *PushListenerProps) { p.TicketURL = "//evil.example/ticket" }, "invalid path"},
		"a remote refresh":       {func(p *PushListenerProps) { p.Refresh = "//evil.example/x" }, "invalid path"},
		"a refresh with a query": {func(p *PushListenerProps) { p.Refresh = "/orders?x=1" }, "invalid path"},
		"a browser's event":      {func(p *PushListenerProps) { p.Event = "click" }, "invalid push event name"},
		"a modifier":             {func(p *PushListenerProps) { p.Event = "fc-push__window" }, "invalid push event name"},
	}
	for name, c := range cases {
		p := pushProps()
		c.edit(&p)
		assertPanics(t, name, c.rule, func() { render(t, PushListener(p), nil) })
	}
	// the most topics a ticket grants
	p := pushProps()
	p.Topics = manyTopics(MaxPushTopics)
	if out := render(t, PushListener(p), nil); strings.Count(out, "orders:t") != MaxPushTopics {
		t.Errorf("100 topics: %s", out)
	}
	// without a refresh the element has no Datastar attribute
	p = pushProps()
	p.Refresh = ""
	if out := render(t, PushListener(p), nil); strings.Contains(out, "data-on") || strings.Contains(out, "data-refresh-url") {
		t.Errorf("no refresh: %s", out)
	}
}

func manyTopics(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = "orders:t" + strings.Repeat("x", i)
	}
	return out
}

// long-run.md, Two ways to stay live: the four gateway-mode props together, never with live.
func TestLongRunIsLiveInOneWay(t *testing.T) {
	gateway := LongRunProps{
		ID: "r", State: LongRunRunning,
		Gateway: "https://platform.example.com/api", Topic: "orders:long-run:prn_1:run_1", TicketURL: "/ui/push/ticket", Refresh: "/ui/long-runs/run_1/refresh",
	}
	out := render(t, LongRun(gateway), nil)
	if !strings.Contains(out, `<fc-push id="r-push" hidden`) || strings.Contains(out, "data-live-url") || strings.Contains(out, "data-init") {
		t.Errorf("gateway mode: %s", out)
	}
	if !strings.HasPrefix(out[strings.Index(out, ">")+1:], "<fc-push ") {
		t.Errorf("the listener is the root's first child: %s", out)
	}
	for _, final := range []LongRunState{LongRunSucceeded, LongRunFailed, LongRunCancelled} {
		p := gateway
		p.State = final
		if out := render(t, LongRun(p), nil); strings.Contains(out, "fc-push") {
			t.Errorf("%s: a final state has no listener: %s", final, out)
		}
	}
	stream := LongRunProps{ID: "r", State: LongRunRunning, Live: "/ui/long-runs/run_1/live"}
	if out := render(t, LongRun(stream), nil); strings.Contains(out, "fc-push") || !strings.Contains(out, `data-live-url="/ui/long-runs/run_1/live"`) {
		t.Errorf("stream mode: %s", out)
	}

	both := gateway
	both.Live = "/ui/long-runs/run_1/live"
	assertPanics(t, "both", "not both", func() { render(t, LongRun(both), nil) })
	for name, edit := range map[string]func(*LongRunProps){
		"no gateway": func(p *LongRunProps) { p.Gateway = "" },
		"no topic":   func(p *LongRunProps) { p.Topic = "" },
		"no ticket":  func(p *LongRunProps) { p.TicketURL = "" },
		"no refresh": func(p *LongRunProps) { p.Refresh = "" },
	} {
		p := gateway
		edit(&p)
		assertPanics(t, name, "given together or not at all", func() { render(t, LongRun(p), nil) })
		p.State = LongRunSucceeded // and in a final state too: the props are wrong whatever is shown
		assertPanics(t, name+" (final)", "given together or not at all", func() { render(t, LongRun(p), nil) })
	}
	bad := gateway
	bad.State = LongRunFailed
	bad.Topic = "orders:{principal}"
	assertPanics(t, "a pattern, final state", "invalid push topic", func() { render(t, LongRun(bad), nil) })
	bad = gateway
	bad.Gateway = "http://platform.example.com/api"
	assertPanics(t, "plain http", "invalid push gateway", func() { render(t, LongRun(bad), nil) })
}

// The workflow progress component has the same two modes.
func TestWorkflowProgressIsLiveInOneWay(t *testing.T) {
	gateway := WorkflowProgressProps{
		ID: "w", State: WorkflowWaiting,
		Gateway: "https://platform.example.com/api", Topic: "orders:workflow:prn_1:wfr_1", TicketURL: "/ui/push/ticket", Refresh: "/ui/workflows/wfr_1/refresh",
	}
	out := render(t, WorkflowProgress(gateway), nil)
	if !strings.Contains(out, `<fc-push id="w-push" hidden`) || strings.Contains(out, "data-live-url") {
		t.Errorf("gateway mode: %s", out)
	}
	for _, final := range []WorkflowState{WorkflowCompleted, WorkflowFailed, WorkflowCancelled} {
		p := gateway
		p.State = final
		if out := render(t, WorkflowProgress(p), nil); strings.Contains(out, "fc-push") {
			t.Errorf("%s: a final state has no listener: %s", final, out)
		}
	}
	both := gateway
	both.Live = "/ui/workflows/wfr_1/live"
	assertPanics(t, "both", "not both", func() { render(t, WorkflowProgress(both), nil) })
	stream := WorkflowProgressProps{ID: "w", State: WorkflowRunning, Live: "/ui/workflows/wfr_1/live"}
	if out := render(t, WorkflowProgress(stream), nil); strings.Contains(out, "fc-push") || !strings.Contains(out, "data-live-url") {
		t.Errorf("stream mode: %s", out)
	}
}

// push-listener.md, Checks: with allowLoopback a gateway may also be plain http on localhost or
// 127.0.0.1 (a platform on the developer's own machine, local and test only), and nothing else.
func TestLoopbackPushGatewayOrigin(t *testing.T) {
	accepted := map[string]string{
		"http://localhost/api":                      "http://localhost",
		"http://localhost:8080/api":                 "http://localhost:8080",
		"http://localhost:8080":                     "http://localhost:8080",
		"http://127.0.0.1:8080/api":                 "http://127.0.0.1:8080",
		"http://127.0.0.1/api":                      "http://127.0.0.1",
		"http://localhost:65535/tenants/acme_1/api": "http://localhost:65535",
		"http://localhost:1/api":                    "http://localhost:1",
	}
	for in, want := range accepted {
		if got, ok := LoopbackPushGatewayOrigin(in); !ok || got != want {
			t.Errorf("LoopbackPushGatewayOrigin(%q) = %q, %v, want %q", in, got, ok, want)
		}
		// it is never a gateway without the choice
		if got, ok := PushGatewayOrigin(in); ok {
			t.Errorf("PushGatewayOrigin(%q) = %q: accepted", in, got)
		}
		assertPanics(t, "PushGateway "+in, "only with allowLoopback", func() { PushGateway(in) })
		p := pushProps()
		p.Gateway = in
		assertPanics(t, "listener "+in, "only with allowLoopback", func() { render(t, PushListener(p), nil) })
		p.AllowLoopback = true
		if out := render(t, PushListener(p), nil); !strings.Contains(out, ` data-gateway="`+in+`" `) {
			t.Errorf("allowLoopback %s: %s", in, out)
		}
	}
	refused := []string{
		"", "http://", "http:///api", "localhost:8080/api", "//localhost:8080/api",
		"https://localhost:8080/api", // an https gateway, not a loopback one
		"http://[::1]:8080/api", "http://[::1]/api", "http://::1/api", "http://[0:0:0:0:0:0:0:1]:8080/api",
		"http://platform.example.com/api", "http://localhost.example.com/api", "http://sub.localhost:8080/api",
		"http://127.0.0.2:8080/api", "http://127.1:8080/api", "http://0.0.0.0:8080/api", "http://10.0.0.1:8080/api",
		"http://2130706433:8080/api", "http://0x7f.0.0.1:8080/api", "http://127.0.0.1.example.com/api",
		"http://Localhost:8080/api", "HTTP://localhost:8080/api", "http://LOCALHOST/api",
		"http://localhost:0/api", "http://localhost:65536/api", "http://localhost:99999/api", "http://localhost:/api", "http://localhost:80a/api",
		"http://localhost:8080/", "http://localhost:8080/api/", "http://localhost:8080//api", "http://localhost:8080/api?x=1",
		"http://localhost:8080/api#x", "http://localhost:8080/a.b", "http://localhost:8080/a b",
		"http://user@localhost:8080/api", "http://user:pw@localhost:8080/api", "http://localhost@evil.example/api",
		"http://localhost:8080/api http://evil.example", "http://localhost:8080/api'; script-src *",
		" http://localhost:8080/api", "http://localhost:8080/api\n", "ws://localhost:8080/api",
	}
	for _, in := range refused {
		if got, ok := LoopbackPushGatewayOrigin(in); ok {
			t.Errorf("LoopbackPushGatewayOrigin(%q) = %q: accepted", in, got)
		}
		if _, https := PushGatewayOrigin(in); https {
			continue // an https gateway is rendered with or without the choice
		}
		p := pushProps()
		p.Gateway, p.AllowLoopback = in, true
		assertPanics(t, "allowLoopback "+in, "invalid push gateway", func() { render(t, PushListener(p), nil) })
	}
	// the choice takes nothing away: an https gateway is still a gateway
	p := pushProps()
	p.AllowLoopback = true
	if out := render(t, PushListener(p), nil); !strings.Contains(out, ` data-gateway="https://platform.example.com/api" `) {
		t.Errorf("allowLoopback with an https gateway: %s", out)
	}
}

// The components that hold a listener pass the choice on, and refuse the same gateways without it.
func TestALoopbackGatewayInTheLongRunAndWorkflowComponents(t *testing.T) {
	run := LongRunProps{
		ID: "r", State: LongRunRunning,
		Gateway: "http://localhost:8080/api", Topic: "orders:long-run:prn_1:run_1", TicketURL: "/ui/push/ticket", Refresh: "/ui/long-runs/run_1/refresh",
	}
	assertPanics(t, "long run without the choice", "only with allowLoopback", func() { render(t, LongRun(run), nil) })
	final := run
	final.State = LongRunSucceeded // the props are wrong whatever is shown
	assertPanics(t, "long run without the choice (final)", "only with allowLoopback", func() { render(t, LongRun(final), nil) })
	run.AllowLoopback = true
	if out := render(t, LongRun(run), nil); !strings.Contains(out, `<fc-push id="r-push" hidden data-gateway="http://localhost:8080/api" `) {
		t.Errorf("long run: %s", out)
	}
	run.Gateway = "http://platform.example.com/api"
	assertPanics(t, "long run, another host", "invalid push gateway", func() { render(t, LongRun(run), nil) })
	run.Gateway = "http://[::1]:8080/api"
	assertPanics(t, "long run, [::1]", "invalid push gateway", func() { render(t, LongRun(run), nil) })
	// the choice is read only in gateway mode
	stream := LongRunProps{ID: "r", State: LongRunRunning, Live: "/ui/long-runs/run_1/live", AllowLoopback: true}
	if out := render(t, LongRun(stream), nil); strings.Contains(out, "fc-push") || !strings.Contains(out, "data-live-url") {
		t.Errorf("stream mode with the choice: %s", out)
	}

	wf := WorkflowProgressProps{
		ID: "w", State: WorkflowWaiting,
		Gateway: "http://127.0.0.1:8080/api", Topic: "orders:workflow:prn_1:wfr_1", TicketURL: "/ui/push/ticket", Refresh: "/ui/workflows/wfr_1/refresh",
	}
	assertPanics(t, "workflow without the choice", "only with allowLoopback", func() { render(t, WorkflowProgress(wf), nil) })
	wf.AllowLoopback = true
	if out := render(t, WorkflowProgress(wf), nil); !strings.Contains(out, `<fc-push id="w-push" hidden data-gateway="http://127.0.0.1:8080/api" `) {
		t.Errorf("workflow: %s", out)
	}
}
