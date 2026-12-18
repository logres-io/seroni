package fwui_test

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/authtest"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
)

const pushGateway = "https://platform.example.com/api"

// pushRig is an application "orders" with real browser sessions (so the sessions' cross-origin
// guard is the real one), the push module as a service has it (push.driver=platform: it mints
// tickets and holds the rules, and hosts nothing), and the UI module with the ticket route.
type pushRig struct {
	rig
	live   *fwui.PushListeners
	pushes *push.Pushes
	// ann is a clerk of client acme (she holds orders:board:read); bob a user of acme without a role
	ann, bob string
}

func newPushRig(t *testing.T, gateway string) *pushRig {
	t.Helper()
	dbURL := fwtest.NewDatabase(t).URL
	db, err := database.Open(t.Context(), "main", dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	clock := fwtest.NewClock(time.Date(2026, 12, 18, 8, 0, 0, 0, time.UTC))
	provider := authtest.Start(clock)
	t.Cleanup(provider.Close)
	provider.Client("app-client", "", origin+"/auth/callback")
	// a key for push tickets made for this test: never a literal in the repository
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0",
		"AUTH_ISSUER": provider.Issuer(), "AUTH_CLIENT_ID": "app-client", "AUTH_PUBLIC_BASE_URL": origin,
		"DATABASE_INSTANCES_MAIN_URL": dbURL,
		"PUSH_TICKET_KEY":             "test:" + base64.RawURLEncoding.EncodeToString(seed),
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("database:\n  instances:\n    main: { url: placeholder }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	app := fw.New("orders", fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithClock(clock),
		fw.WithOutput(io.Discard, io.Discard), fw.WithLogger(slog.New(slog.DiscardHandler)))
	database.Declare(app)
	web := httpfw.Declare(app)
	ad := auth.Declare(app, web)
	pd := push.Declare(app)
	pd.Topic("orders:user:{principal}")
	pd.Topic("orders:client:{client}:board", push.Requires("orders:board:read"))
	pd.PublicTopic("orders:announcements")
	ud := fwui.Declare(app)
	out := &pushRig{}
	out.t = t
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		am, err := ad.Build(ctx, b, auth.SessionStore(auth.MemoryStoreFactory()),
			auth.Permissions(auth.ByRole(map[string][]string{"orders:clerk": {"orders:board:read"}})))
		if err != nil {
			return nil, err
		}
		out.auth = am
		pushes, err := pd.Build(ctx, b, db, nil)
		if err != nil {
			return nil, err
		}
		out.pushes = pushes
		um, err := ud.Build(b, fwui.WithViews(views.WithLogin("/auth/login", "")), fwui.WithPushGateway(gateway))
		if err != nil {
			return nil, err
		}
		out.module = um
		if out.live, err = fwui.NewPushListeners(um, pushes); err != nil {
			return nil, err
		}
		pages := httpfw.NewRoutes("pages")
		// a page that asks for itself again when the client's board changes
		pages.HandleContext("GET /board", func(w http.ResponseWriter, req *http.Request, cx fw.Context) error {
			return um.Views().Page(w, req, "Board", out.live.Listener("board-live", "/board", "orders:client:"+cx.Client().String()+":board"))
		})
		srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{am.Routes(), um.Routes(), out.live.Routes(), pages}, httpfw.WithResolver(am.Resolver()))
		if err != nil {
			return nil, err
		}
		out.handler = srv.Handler()
		return srv, nil
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	signIn, err := out.auth.Testing()
	if err != nil {
		t.Fatal(err)
	}
	if out.ann, err = signIn.Cookie(t.Context(), auth.ClientUser("prn_ann", "clt_1", "acme", "orders:clerk")); err != nil {
		t.Fatal(err)
	}
	if out.bob, err = signIn.Cookie(t.Context(), auth.ClientUser("prn_bob", "clt_1", "acme")); err != nil {
		t.Fatal(err)
	}
	return out
}

// ticket asks the ticket route as the element does: a same-origin fetch with a JSON body.
func (r *pushRig) ticket(cookie string, topics ...string) answer {
	r.t.Helper()
	body, err := json.Marshal(map[string][]string{"topics": topics})
	if err != nil {
		r.t.Fatal(err)
	}
	return r.post(cookie, string(body), "Sec-Fetch-Site", "same-origin", "Content-Type", "application/json")
}

func (r *pushRig) post(cookie, body string, headers ...string) answer {
	r.t.Helper()
	r.cookie = cookie
	return r.send("POST", "/ui/push/ticket", body, headers...)
}

// claimsOf decodes a ticket's payload. The ticket itself is never printed.
func claimsOf(t *testing.T, a answer) map[string]any {
	t.Helper()
	var body struct {
		Ticket string `json:"ticket"`
	}
	if err := json.Unmarshal(a.Body.Bytes(), &body); err != nil {
		t.Fatalf("the answer is not {ticket}: %v", err)
	}
	parts := strings.Split(body.Ticket, ".")
	if len(parts) != 3 {
		t.Fatalf("the ticket has %d parts, want a compact JWS", len(parts))
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil {
		t.Fatal(err)
	}
	return claims
}

// Contract section 21 rule 4: a signed-in reader gets a ticket for the topics the declared rules
// allow her, minted for her client and principal.
func TestTheTicketRouteMintsForTheTopicsTheRulesAllow(t *testing.T) {
	r := newPushRig(t, pushGateway)
	topics := []string{"orders:user:prn_ann", "orders:client:acme:board", "orders:announcements"}
	got := r.ticket(r.ann, topics...)
	if got.Code != 200 || got.Header().Get("Cache-Control") != "no-store" || !strings.HasPrefix(got.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("ticket: %d %v", got.Code, got.Header())
	}
	c := claimsOf(t, got)
	if c["iss"] != "orders" || c["aud"] != push.TicketAudience || c["client"] != "acme" || c["sub"] != "prn_ann" {
		t.Errorf("claims iss=%v aud=%v client=%v sub=%v", c["iss"], c["aud"], c["client"], c["sub"])
	}
	var granted []string
	for _, v := range c["topics"].([]any) {
		granted = append(granted, v.(string))
	}
	if strings.Join(granted, " ") != strings.Join(topics, " ") {
		t.Errorf("topics %v, want %v", granted, topics)
	}
	if ttl := c["exp"].(float64) - c["iat"].(float64); ttl != push.TicketTTL.Seconds() {
		t.Errorf("the ticket lives %v seconds, want %v", ttl, push.TicketTTL.Seconds())
	}
	// bob holds no permission: his own topic and the public one, nothing else
	if got := r.ticket(r.bob, "orders:user:prn_bob", "orders:announcements"); got.Code != 200 || claimsOf(t, got)["sub"] != "prn_bob" {
		t.Errorf("bob's own topics: %d", got.Code)
	}
	// the route is fixed and is a POST
	r.cookie = r.ann
	if got := r.send("GET", "/ui/push/ticket", ""); got.Code != 405 {
		t.Errorf("GET: %d", got.Code)
	}
	if r.live.TicketPath() != "/ui/push/ticket" {
		t.Errorf("TicketPath = %q", r.live.TicketPath())
	}
}

func TestTheTicketRouteRefusesWithoutAContext(t *testing.T) {
	r := newPushRig(t, pushGateway)
	got := r.ticket("", "orders:announcements")
	if got.Code != 401 || strings.Contains(got.body(), "ticket") {
		t.Errorf("no session: %d %s", got.Code, got.body())
	}
	if got := r.ticket("fw_session=not-a-session", "orders:announcements"); got.Code != 401 {
		t.Errorf("a made-up session: %d", got.Code)
	}
}

// One topic no rule allows refuses the whole request: nothing is minted.
func TestTheTicketRouteRefusesATopicTheRulesDoNotAllow(t *testing.T) {
	r := newPushRig(t, pushGateway)
	for name, c := range map[string]struct {
		cookie string
		topics []string
	}{
		"another principal's topic":     {r.ann, []string{"orders:user:prn_bob"}},
		"a permission she lacks":        {r.bob, []string{"orders:client:acme:board"}},
		"another client's topic":        {r.ann, []string{"orders:client:globex:board"}},
		"a topic no rule names":         {r.ann, []string{"orders:order:ord_1"}},
		"a rule's shape, longer":        {r.ann, []string{"orders:user:prn_ann:extra"}},
		"one allowed and one forbidden": {r.ann, []string{"orders:user:prn_ann", "orders:user:prn_bob"}},
		"forbidden among the public":    {r.bob, []string{"orders:announcements", "orders:client:acme:board"}},
	} {
		got := r.ticket(c.cookie, c.topics...)
		if got.Code != 403 || !strings.Contains(got.body(), `"TOPIC_FORBIDDEN"`) || strings.Contains(got.body(), `"ticket"`) {
			t.Errorf("%s: %d %s", name, got.Code, got.body())
		}
		// the refusal does not repeat a topic: the caller sent it and nobody else should read it
		for _, topic := range c.topics {
			if strings.Contains(got.body(), topic) {
				t.Errorf("%s: the refusal names %s", name, topic)
			}
		}
	}
}

func TestTheTicketRouteRefusesWhatIsNotATopicOfThisApplication(t *testing.T) {
	r := newPushRig(t, pushGateway)
	many := make([]string, kit.MaxPushTopics+1)
	for i := range many {
		many[i] = "orders:announcements"
	}
	for name, topics := range map[string][]string{
		"no topics":                {},
		"too many":                 many,
		"a pattern":                {"orders:user:{principal}"},
		"a wildcard":               {"orders:*"},
		"another application":      {"billing:user:prn_ann"},
		"the application alone":    {"orders"},
		"an empty segment":         {"orders::board"},
		"a space":                  {"orders:user:prn ann"},
		"empty":                    {""},
		"a prefix of the app code": {"orders-eu:announcements"},
	} {
		if got := r.ticket(r.ann, topics...); got.Code != 400 || !strings.Contains(got.body(), `"VALIDATION"`) {
			t.Errorf("%s: %d %s", name, got.Code, got.body())
		}
	}
	json := []string{"Sec-Fetch-Site", "same-origin", "Content-Type", "application/json"}
	for name, body := range map[string]string{
		"not JSON":          `topics=orders:announcements`,
		"topics not a list": `{"topics":"orders:announcements"}`,
		"an unknown member": `{"topics":["orders:announcements"],"ttl":86400}`,
		"no topics member":  `{}`,
		"an empty body":     ``,
	} {
		if got := r.post(r.ann, body, json...); got.Code != 400 {
			t.Errorf("%s: %d %s", name, got.Code, got.body())
		}
	}
	// a body over the route's limit
	if got := r.post(r.ann, `{"topics":["orders:`+strings.Repeat("a", 70<<10)+`"]}`, json...); got.Code != 413 {
		t.Errorf("a large body: %d", got.Code)
	}
}

// The sessions' guard (sessions contract 7.2) protects the route as it does every cookie-authenticated
// unsafe request: there is no token to send, the request must be same-origin and JSON.
func TestTheTicketRouteIsBehindTheSessionsCrossOriginGuard(t *testing.T) {
	r := newPushRig(t, pushGateway)
	body := `{"topics":["orders:announcements"]}`
	if got := r.post(r.ann, body, "Origin", origin, "Content-Type", "application/json"); got.Code != 200 {
		t.Errorf("a matching Origin: %d %s", got.Code, got.body())
	}
	for name, headers := range map[string][]string{
		"cross-site":         {"Sec-Fetch-Site", "cross-site", "Content-Type", "application/json"},
		"same-site":          {"Sec-Fetch-Site", "same-site", "Content-Type", "application/json"},
		"no provenance":      {"Content-Type", "application/json"},
		"another Origin":     {"Origin", "https://evil.example", "Content-Type", "application/json"},
		"the gateway Origin": {"Origin", "https://platform.example.com", "Content-Type", "application/json"},
	} {
		got := r.post(r.ann, body, headers...)
		if got.Code != 403 || !strings.Contains(got.body(), "CROSS_ORIGIN_REQUEST") || strings.Contains(got.body(), `"ticket"`) {
			t.Errorf("%s: %d %s", name, got.Code, got.body())
		}
	}
	// a form post (what a cross-site page can send without a preflight) is not JSON
	for _, ctype := range []string{"application/x-www-form-urlencoded", "text/plain", ""} {
		if got := r.post(r.ann, body, "Sec-Fetch-Site", "same-origin", "Content-Type", ctype); got.Code != 415 {
			t.Errorf("content type %q: %d", ctype, got.Code)
		}
	}
}

// Contract section 21 rules 5 and 6: with a gateway the page policy lets scripts reach its origin,
// every document loads the element's script, and a listener carries the gateway and the ticket route.
func TestAGatewayWidensConnectSrcLoadsTheScriptAndRendersTheListener(t *testing.T) {
	r := newPushRig(t, pushGateway)
	r.cookie = r.ann
	got := r.send("GET", "/board", "")
	want, err := views.CSPWithSources(nil, nil, []string{"https://platform.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	if csp := got.Header().Get("Content-Security-Policy"); got.Code != 200 || csp != want ||
		!strings.Contains(csp, "; connect-src 'self' https://platform.example.com; frame-ancestors 'none';") {
		t.Errorf("%d CSP %q", got.Code, csp)
	}
	if script := `<script type="module" src="` + r.module.Assets().URL("fc-push.js") + `"></script>`; !strings.Contains(got.body(), script) {
		t.Errorf("the document does not load %s", script)
	}
	element := `<fc-push id="board-live" hidden data-gateway="https://platform.example.com/api" data-topics="orders:client:acme:board" data-ticket-url="/ui/push/ticket" data-event="fc-push"`
	if !strings.Contains(got.body(), element) || !strings.Contains(got.body(), `data-refresh-url="/board"`) ||
		!strings.Contains(got.body(), `data-on:fc-push="@get(el.dataset.refreshUrl)"`) {
		t.Errorf("the listener: %s", got.body())
	}
	// what the element's event fetches: the page again, as one patch of the page fragment, and the answer ends
	patch := r.send("GET", "/board", "", "Datastar-Request", "true")
	if patch.Code != 200 || !strings.HasPrefix(patch.Header().Get("Content-Type"), "text/event-stream") ||
		strings.Count(patch.body(), "event: datastar-patch-elements") != 1 || !strings.Contains(patch.body(), element) {
		t.Errorf("the refresh: %d %v %s", patch.Code, patch.Header(), patch.body())
	}
	if !r.live.Enabled() || r.module.PushGateway() != pushGateway {
		t.Errorf("Enabled %v, PushGateway %q", r.live.Enabled(), r.module.PushGateway())
	}
	if p, ok := r.live.Props("x", "", "orders:announcements"); !ok || p.Gateway != pushGateway || p.TicketURL != "/ui/push/ticket" || p.Refresh != "" {
		t.Errorf("Props = %+v, %v", p, ok)
	}
}

// Contract section 21 rules 5 and 6: in local and test (the rig runs in test) the platform may be
// on the developer's own machine. Its plain-http loopback origin is in the policy, the listener
// carries the gateway, and a ticket is minted as for any other gateway.
func TestALoopbackGatewayIsListenedToInTest(t *testing.T) {
	const gateway = "http://localhost:8080/api"
	r := newPushRig(t, gateway)
	r.cookie = r.ann
	got := r.send("GET", "/board", "")
	want, err := views.CSPWithLoopbackSources(nil, nil, []string{"http://localhost:8080"})
	if err != nil {
		t.Fatal(err)
	}
	if csp := got.Header().Get("Content-Security-Policy"); got.Code != 200 || csp != want ||
		!strings.Contains(csp, "; connect-src 'self' http://localhost:8080; frame-ancestors 'none';") {
		t.Errorf("%d CSP %q", got.Code, csp)
	}
	element := `<fc-push id="board-live" hidden data-gateway="http://localhost:8080/api" data-topics="orders:client:acme:board" data-ticket-url="/ui/push/ticket" data-event="fc-push"`
	if !strings.Contains(got.body(), element) || !strings.Contains(got.body(), `src="`+r.module.Assets().URL("fc-push.js")+`"`) {
		t.Errorf("the listener: %s", got.body())
	}
	if p, ok := r.live.Props("x", "", "orders:announcements"); !ok || p.Gateway != gateway || !p.AllowLoopback {
		t.Errorf("Props = %+v, %v", p, ok)
	}
	if a := r.ticket(r.ann, "orders:client:acme:board"); a.Code != 200 {
		t.Errorf("the ticket: %d %s", a.Code, a.body())
	}
	// an https gateway's listeners do not carry the choice
	if p, ok := newPushRig(t, pushGateway).live.Props("x", "", "orders:announcements"); !ok || p.AllowLoopback {
		t.Errorf("Props with an https gateway = %+v, %v", p, ok)
	}
}

// Without a gateway nothing changes: the policy, the scripts, and a listener renders nothing. The
// ticket route is still there (it is the service's, whatever the pages do).
func TestWithoutAGatewayNothingChanges(t *testing.T) {
	r := newPushRig(t, "")
	r.cookie = r.ann
	got := r.send("GET", "/board", "")
	want, err := views.CSP()
	if err != nil {
		t.Fatal(err)
	}
	if csp := got.Header().Get("Content-Security-Policy"); got.Code != 200 || csp != want {
		t.Errorf("%d CSP %q", got.Code, csp)
	}
	if strings.Contains(got.body(), "fc-push") {
		t.Errorf("a page without a gateway mentions fc-push: %s", got.body())
	}
	if r.live.Enabled() || r.module.PushGateway() != "" {
		t.Errorf("Enabled %v, PushGateway %q", r.live.Enabled(), r.module.PushGateway())
	}
	if _, ok := r.live.Props("x", "/board", "orders:announcements"); ok {
		t.Error("Props without a gateway")
	}
	if got := r.ticket(r.ann, "orders:announcements"); got.Code != 200 {
		t.Errorf("the ticket route without a gateway: %d", got.Code)
	}
}

func TestNewPushListenersNeedsBothModulesAndALiteralPrefix(t *testing.T) {
	r := newPushRig(t, pushGateway)
	if _, err := fwui.NewPushListeners(r.module, nil); err == nil {
		t.Error("no push module accepted")
	}
	if _, err := fwui.NewPushListeners(nil, r.pushes); err == nil {
		t.Error("no UI module accepted")
	}
	for _, bad := range []string{"ui", "/ui/", "/ui/{id}", "/a b", "//ui"} {
		if _, err := fwui.NewPushListeners(r.module, r.pushes, fwui.PushPrefix(bad)); err == nil || !strings.Contains(err.Error(), "literal path segments") {
			t.Errorf("prefix %q: %v", bad, err)
		}
	}
	other, err := fwui.NewPushListeners(r.module, r.pushes, fwui.PushPrefix("/app/ui"))
	if err != nil {
		t.Fatal(err)
	}
	if p, ok := other.Props("x", "/app", "orders:announcements"); !ok || other.TicketPath() != "/app/ui/push/ticket" || p.TicketURL != "/app/ui/push/ticket" {
		t.Errorf("TicketPath %q, props %+v", other.TicketPath(), p)
	}
	root, err := fwui.NewPushListeners(r.module, r.pushes, fwui.PushPrefix(""))
	if err != nil {
		t.Fatal(err)
	}
	if root.TicketPath() != "/push/ticket" {
		t.Errorf("an empty prefix: %q", root.TicketPath())
	}
}
