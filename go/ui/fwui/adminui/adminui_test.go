package adminui_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"

	"github.com/a-h/templ"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/openapi"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/fwui/adminui"
	"seroni.logres.io/go/ui/i18n"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
)

// ---- stand-in sections: the platform sections' operations, ids, paths and permissions, over canned wire --

const app = "orders"

func perm(section, action string) string { return app + ":admin:" + section + ":" + action }

// platform is the stand-in sections' state: canned answers, the calls each operation got, and a
// failure to answer with per operation.
type platform struct {
	mu    sync.Mutex
	calls map[string]int
	fail  map[string]*httpfw.Error
	link  string
}

func (p *platform) hit(id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls[id]++
	if e := p.fail[id]; e != nil {
		return e
	}
	return nil
}

func (p *platform) count(id string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.calls[id]
}

type obj = map[string]any

// wire is a canned answer: a struct, as the OpenAPI emitter requires, that writes its body as JSON.
type wire struct{ body obj }

func (w wire) MarshalJSON() ([]byte, error) { return json.Marshal(w.body) }

func (wire) JSONSchema() openapi.Schema { return openapi.Object() }

var (
	qText   = httpfw.Query[string]("q").Optional()
	qLimit  = httpfw.Query[int32]("limit").Default(50)
	qAfter  = httpfw.Query[string]("after").Optional()
	qStatus = httpfw.Query[string]("status").Optional()
	qActive = httpfw.Query[string]("active").Optional()
	qType   = httpfw.Query[string]("type").Optional()
	qCorr   = httpfw.Query[string]("correlationId").Optional()
	qCode   = httpfw.Query[string]("code").Optional()
	qSince  = httpfw.Query[string]("since").Optional()
	pID     = httpfw.Path[string]("id")
	pName   = httpfw.Path[string]("name")
)

type inviteIn struct {
	Email            string   `json:"email"`
	Name             string   `json:"name"`
	ClientID         string   `json:"clientId"`
	Roles            []string `json:"roles"`
	SendInvitation   *bool    `json:"sendInvitation,omitzero"`
	ReturnInviteLink *bool    `json:"returnInviteLink,omitzero"`
}

type resendIn struct {
	ReturnInviteLink *bool `json:"returnInviteLink,omitzero"`
}

var inviteRules = validate.Of(
	validate.FieldOf(func(b *inviteIn) *string { return &b.Email }, validate.NotBlank()),
	validate.FieldOf(func(b *inviteIn) *string { return &b.Name }, validate.NotBlank()),
	validate.FieldOf(func(b *inviteIn) *string { return &b.ClientID }, validate.NotBlank()),
	validate.FieldOf(func(b *inviteIn) *[]string { return &b.Roles }, validate.Size[string](1, 50)))

func getOp(pattern, id, permission string, query ...httpfw.QueryDecl) httpfw.Operation[httpfw.NoBody, wire] {
	b := httpfw.Get[wire](pattern).ID(id).Tag("admin").Permission(fw.MustPermission(permission)).Query(query...)
	if strings.Contains(pattern, "{id}") {
		b = b.Path(pID)
	}
	if strings.Contains(pattern, "{name}") {
		b = b.Path(pName)
	}
	return b.Build()
}

var (
	user1 = obj{
		"id": "u1", "email": "ann@example.com", "name": "Ann Smith", "active": true, "clientId": "acme", "idpType": "INTERNAL",
		"roles": []string{"orders:clerk"}, "invitation": "PENDING", "createdAt": "2026-12-01T08:00:00Z",
	}
	user2 = obj{
		"id": "u2", "email": "bob@example.com", "name": "Bob Jones", "active": true, "clientId": "acme", "idpType": "OIDC",
		"roles": []string{"orders:admin"}, "createdAt": "2026-12-01T08:00:00Z", "lastLoginAt": "2026-12-03T08:00:00Z",
	}
)

// declarePlatform registers the four platform sections with stand-in operations and returns the
// table that binds them.
func declarePlatform(adm *admin.Declared, p *platform) *httpfw.Routes {
	rt := httpfw.NewRoutes("stand-in")
	get := func(op httpfw.Operation[httpfw.NoBody, wire], answer func(in httpfw.In[httpfw.NoBody]) (obj, error)) httpfw.Operation[httpfw.NoBody, wire] {
		id := op.Info().ID
		rt.Bind(httpfw.Handle(op, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (wire, error) {
			if err := p.hit(id); err != nil {
				return wire{}, err
			}
			body, err := answer(in)
			return wire{body}, err
		}))
		return op
	}
	page := func(items ...obj) obj { return obj{"items": items, "nextCursor": "c2"} }
	notFound := func(code string) error {
		return httpfw.NewError(http.StatusNotFound, code, "there is no such record of this application")
	}

	listET := get(getOp("/api/admin/event-types", "listAdminEventTypes", perm("event-types", "view"), qStatus, qText, qLimit, qAfter),
		func(httpfw.In[httpfw.NoBody]) (obj, error) {
			return page(obj{"id": "et1", "code": "orders:sales:order:placed", "name": "Order placed", "subdomain": "sales", "aggregate": "order", "event": "placed", "status": "CURRENT", "versionCount": 2}), nil
		})
	getET := get(getOp("/api/admin/event-types/{id}", "getAdminEventType", perm("event-types", "view")),
		func(in httpfw.In[httpfw.NoBody]) (obj, error) {
			if in.Request.PathValue("id") != "et1" {
				return nil, notFound("EVENT_TYPE_NOT_FOUND")
			}
			return obj{
				"eventType": obj{"id": "et1", "code": "orders:sales:order:placed", "name": "Order placed", "subdomain": "sales", "aggregate": "order", "event": "placed", "status": "CURRENT", "versionCount": 1},
				"versions":  []obj{{"version": "1.0", "status": "CURRENT", "schema": `{"type":"object"}`}},
			}, nil
		})
	listRoles := get(getOp("/api/admin/roles", "listAdminRoles", perm("roles", "view"), qText, qLimit, qAfter),
		func(httpfw.In[httpfw.NoBody]) (obj, error) {
			return page(obj{"id": "r1", "name": "orders:clerk", "displayName": "Clerk", "source": "CODE", "clientManaged": true, "permissionCount": 3},
				obj{"id": "r2", "name": "orders:admin", "displayName": "Administrator", "source": "CODE", "clientManaged": false, "permissionCount": 9}), nil
		})
	getRole := get(getOp("/api/admin/roles/{name}", "getAdminRole", perm("roles", "view")),
		func(in httpfw.In[httpfw.NoBody]) (obj, error) {
			return obj{
				"role":        obj{"id": "r1", "name": in.Request.PathValue("name"), "displayName": "Clerk", "source": "CODE", "clientManaged": true, "permissionCount": 1},
				"permissions": []string{"orders:orders:order:view"},
			}, nil
		})
	adm.Section(admin.NewSection("event-types", "Event types", "/admin/event-types", perm("event-types", "view")).Serving(listET, getET),
		admin.NewSection("roles", "Roles", "/admin/roles", perm("roles", "view")).Serving(listRoles, getRole))

	listUsers := get(getOp("/api/admin/users", "listAdminUsers", perm("users", "view"), qText, qActive, qLimit, qAfter),
		func(httpfw.In[httpfw.NoBody]) (obj, error) { return page(user1, user2), nil })
	getUser := get(getOp("/api/admin/users/{id}", "getAdminUser", perm("users", "view")),
		func(in httpfw.In[httpfw.NoBody]) (obj, error) {
			switch in.Request.PathValue("id") {
			case "u1":
				return user1, nil
			case "u2":
				return user2, nil
			}
			return nil, notFound("USER_NOT_FOUND")
		})
	listInv := get(getOp("/api/admin/invitations", "listAdminInvitations", perm("users", "view"), qStatus, qLimit, qAfter),
		func(httpfw.In[httpfw.NoBody]) (obj, error) {
			return obj{"items": []obj{{"userId": "u1", "email": "ann@example.com", "name": "Ann Smith", "clientId": "acme", "roles": []string{"orders:clerk"}, "status": "PENDING", "createdAt": "2026-12-01T08:00:00Z"}}}, nil
		})
	invite := httpfw.Post[inviteIn, wire]("/api/admin/users", inviteRules).ID("inviteAdminUser").Tag("admin").
		Status(http.StatusCreated).Permission(fw.MustPermission(perm("users", "invite"))).Build()
	rt.Bind(httpfw.Handle(invite, func(_ context.Context, _ fw.Context, in httpfw.In[inviteIn]) (wire, error) {
		if err := p.hit("inviteAdminUser"); err != nil {
			return wire{}, err
		}
		out := obj{"id": "u3", "invitationSent": true}
		if in.Body.ReturnInviteLink != nil && *in.Body.ReturnInviteLink {
			out = obj{"id": "u3", "invitationSent": false, "inviteLink": p.link}
		}
		return wire{out}, nil
	}))
	resend := httpfw.Post[resendIn, wire]("/api/admin/invitations/{id}/resend", validate.None[resendIn]()).ID("resendAdminInvitation").Tag("admin").
		Path(pID).Permission(fw.MustPermission(perm("users", "resend"))).Build()
	rt.Bind(httpfw.Handle(resend, func(_ context.Context, _ fw.Context, in httpfw.In[resendIn]) (wire, error) {
		if err := p.hit("resendAdminInvitation"); err != nil {
			return wire{}, err
		}
		if in.Body.ReturnInviteLink != nil && *in.Body.ReturnInviteLink {
			return wire{obj{"inviteLink": p.link, "expiresAt": "2026-12-11T08:00:00Z"}}, nil
		}
		return wire{obj{"expiresAt": "2026-12-11T08:00:00Z"}}, nil
	}))
	revoke := httpfw.Delete[httpfw.NoBody]("/api/admin/invitations/{id}").ID("revokeAdminInvitation").Tag("admin").
		Path(pID).Permission(fw.MustPermission(perm("users", "revoke"))).Build()
	rt.Bind(httpfw.Handle(revoke, func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		return httpfw.NoBody{}, p.hit("revokeAdminInvitation")
	}))
	adm.Section(admin.NewSection("users", "Users", "/admin/users", perm("users", "view")).
		Serving(listUsers, getUser, invite, listInv, resend, revoke))

	listEvents := get(getOp("/api/admin/events", "listAdminEvents", perm("activity", "view"), qType, qCorr, qSince, qLimit, qAfter),
		func(httpfw.In[httpfw.NoBody]) (obj, error) {
			return page(obj{"id": "e1", "type": "orders:sales:order:placed", "source": "orders", "subject": "order/1", "time": "2026-12-04T08:00:00Z", "clientId": "acme"}), nil
		})
	getEvent := get(getOp("/api/admin/events/{id}", "getAdminEvent", perm("activity", "view")),
		func(httpfw.In[httpfw.NoBody]) (obj, error) {
			return obj{
				"event": obj{"id": "e1", "type": "orders:sales:order:placed", "source": "orders", "time": "2026-12-04T08:00:00Z"},
				"data":  `{"orderId":"o1"}`, "dataTruncated": false, "context": []obj{{"key": "tenant", "value": "acme"}},
				"dispatchJobs": []obj{{"id": "j1", "code": "orders:sales:order:placed", "status": "FAILED", "kind": "EVENT", "targetUrl": "https://sub.example/hook", "mode": "IMMEDIATE", "createdAt": "2026-12-04T08:00:00Z", "attemptCount": 1}},
			}, nil
		})
	listJobs := get(getOp("/api/admin/dispatch-jobs", "listAdminDispatchJobs", perm("activity", "view"), qStatus, qCode, qSince, qLimit, qAfter),
		func(httpfw.In[httpfw.NoBody]) (obj, error) {
			return page(obj{"id": "j1", "code": "orders:sales:order:placed", "status": "FAILED", "kind": "EVENT", "targetUrl": "https://sub.example/hook", "mode": "IMMEDIATE", "createdAt": "2026-12-04T08:00:00Z", "attemptCount": 1}), nil
		})
	getJob := get(getOp("/api/admin/dispatch-jobs/{id}", "getAdminDispatchJob", perm("activity", "view")),
		func(httpfw.In[httpfw.NoBody]) (obj, error) {
			return obj{
				"job":      obj{"id": "j1", "eventId": "e1", "code": "orders:sales:order:placed", "status": "FAILED", "kind": "EVENT", "targetUrl": "https://sub.example/hook", "mode": "IMMEDIATE", "createdAt": "2026-12-04T08:00:00Z", "attemptCount": 1},
				"protocol": "HTTP", "lastError": "503 from subscriber",
				"attempts": []obj{{"attemptNumber": 1, "attemptedAt": "2026-12-04T08:00:01Z", "responseCode": 503, "responseBody": "busy", "responseBodyTruncated": false, "success": false, "errorMessage": "subscriber unavailable"}},
			}, nil
		})
	adm.Section(admin.NewSection("activity", "Activity", "/admin/activity", perm("activity", "view")).Serving(listEvents, getEvent, listJobs, getJob))
	return rt
}

// ---- the rig -------------------------------------------------------------------------------------

// resolver reads the caller from headers: X-Perms (comma separated; absent: not signed in) and X-Tier.
type resolver struct{}

func (resolver) Resolve(r *http.Request) (fw.Context, error) {
	header, ok := r.Header["X-Perms"]
	if !ok {
		return fw.Context{}, httpfw.Unauthenticated("not signed in")
	}
	var perms []fw.Permission
	for p := range strings.SplitSeq(strings.Join(header, ","), ",") {
		if p = strings.TrimSpace(p); p != "" {
			perms = append(perms, fw.MustPermission(p))
		}
	}
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_ann")).WithPermissions(perms...)
	if tier := r.Header.Get("X-Tier"); tier != "" {
		cx = cx.WithTier(tier)
	}
	return cx, nil
}

type rig struct {
	t        *testing.T
	handler  http.Handler
	platform *platform
	pages    *adminui.Pages
}

type rigOptions struct {
	unbound bool             // the stand-in routes are not given to the server
	opts    []adminui.Option // options of adminui.New
}

func newRig(t *testing.T, o rigOptions) *rig {
	t.Helper()
	r := &rig{t: t}
	if err := startRig(t, o, r); err != nil {
		t.Fatalf("start: %v", err)
	}
	return r
}

// startRig builds and starts the application into r.
func startRig(t *testing.T, o rigOptions, r *rig) error {
	t.Helper()
	p := &platform{calls: map[string]int{}, fail: map[string]*httpfw.Error{}, link: "https://platform.example/invite/" + strings.Repeat("k", 24)}
	env := map[string]string{"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0"}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("app:\n  health:\n    timeout: 3s\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := fw.New(app, fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithOutput(io.Discard, io.Discard), fw.WithLogger(slog.New(slog.DiscardHandler)))
	web := httpfw.Declare(a)
	adm := admin.Declare(web, fw.MustApplicationCode(app))
	adm.Config()
	standIn := declarePlatform(adm, p)
	// the application's own section, and a section for platform operators only
	adm.Section(admin.NewSection("orders", "Orders", "/admin/orders", perm("orders", "view")).WithIcon("i-lucide-list"),
		admin.NewSection("ops", "Operations", "/admin/ops", perm("ops", "view")).WithIcon("i-lucide-not-in-the-sprite").OperatorsOnly())
	ud := fwui.Declare(a)
	r.platform = p
	run, err := a.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		admRoutes, err := adm.Build(b)
		if err != nil {
			return nil, err
		}
		mod, err := ud.Build(b, fwui.WithViews(views.WithShell(func(*http.Request) kit.AppShellProps {
			return kit.AppShellProps{
				LogoHref: "/orders", Version: "1", SignOutAction: "/auth/logout",
				Nav:  []kit.NavGroup{{Label: "Orders", Items: []kit.NavItem{{Label: "All orders", Href: "/orders"}}}},
				User: kit.ShellUser{Name: "Ann Smith", Initials: "AS"},
			}
		}), views.WithLocales(i18n.Config{Supported: []string{"en", "af"}})))
		if err != nil {
			return nil, err
		}
		pages, err := adminui.New(mod, adm, append([]adminui.Option{adminui.BackTo("/orders")}, o.opts...)...)
		if err != nil {
			return nil, err
		}
		r.pages = pages
		own := httpfw.NewRoutes("orders")
		own.HandleContext("GET /admin/orders", func(w http.ResponseWriter, req *http.Request, cx fw.Context) error {
			return pages.Page(w, req, cx, "orders", "Orders", templ.Raw(`<p id="own-orders">The demo's own admin page.</p>`))
		})
		tables := []*httpfw.Routes{mod.Routes(), admRoutes, pages.Routes(), own}
		if !o.unbound {
			tables = append(tables, standIn)
		}
		srv, err := httpfw.NewServer(b, web, tables, httpfw.WithResolver(resolver{}))
		if err != nil {
			return nil, err
		}
		r.handler = srv.Handler()
		return srv, nil
	})
	if err != nil {
		return err
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return nil
}

type answer struct {
	status int
	body   string
	header http.Header
}

type call struct {
	method   string
	target   string
	perms    []string // nil: not signed in
	tier     string
	datastar bool
	form     url.Values
	lang     string
}

var everything = []string{app + ":admin:*:*"}

func (r *rig) do(c call) answer {
	r.t.Helper()
	if c.method == "" {
		c.method = http.MethodGet
	}
	var body io.Reader = http.NoBody
	if c.form != nil {
		body = strings.NewReader(c.form.Encode())
	}
	req := httptest.NewRequest(c.method, c.target, body)
	if c.form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if c.perms != nil {
		req.Header.Set("X-Perms", strings.Join(c.perms, ","))
	}
	if c.tier != "" {
		req.Header.Set("X-Tier", c.tier)
	}
	if c.datastar {
		req.Header.Set("Datastar-Request", "true")
	}
	if c.lang != "" {
		req.Header.Set("Accept-Language", c.lang)
	}
	rec := httptest.NewRecorder()
	r.handler.ServeHTTP(rec, req)
	b, _ := io.ReadAll(rec.Result().Body)
	return answer{status: rec.Code, body: string(b), header: rec.Result().Header}
}

func (r *rig) get(target string, perms []string) answer {
	r.t.Helper()
	return r.do(call{target: target, perms: perms})
}

func must(t *testing.T, a answer, status int, wants ...string) {
	t.Helper()
	if a.status != status {
		t.Fatalf("status %d, want %d\n%s", a.status, status, a.body)
	}
	for _, w := range wants {
		if !strings.Contains(a.body, w) {
			t.Fatalf("the answer lacks %q\n%s", w, a.body)
		}
	}
}

func mustNot(t *testing.T, a answer, unwanted ...string) {
	t.Helper()
	for _, u := range unwanted {
		if strings.Contains(a.body, u) {
			t.Fatalf("the answer has %q\n%s", u, a.body)
		}
	}
}

var (
	inlineScript = regexp.MustCompile(`<script(?:\s[^>]*)?>[^<]+</script>`)
	onAttribute  = regexp.MustCompile(`\son[a-z]+=`)
)

// ---- each page renders -----------------------------------------------------------------------------

func TestEachPageRendersAsADocumentAndAsAPatch(t *testing.T) {
	r := newRig(t, rigOptions{})
	pages := map[string][]string{
		"/admin/about":                           {"Application", "Health", `id="admin-about"`},
		"/admin/config":                          {"app.health.timeout", "PT3S", "Environment test"},
		"/admin/event-types":                     {"orders:sales:order:placed", "Order placed", "CURRENT"},
		"/admin/event-types/et1":                 {"Specification", "1.0", "subdomain"},
		"/admin/roles":                           {"orders:clerk", "Administrator"},
		"/admin/roles/orders:clerk":              {"orders:orders:order:view"},
		"/admin/users":                           {"Ann Smith", "bob@example.com", "PENDING", "clerk"},
		"/admin/users?show=PENDING":              {"Ann Smith"},
		"/admin/users/u2":                        {"Bob Jones", "Company directory"},
		"/admin/activity":                        {"orders:sales:order:placed", "order/1"},
		"/admin/activity?view=jobs":              {"FAILED", `aria-current="page"`},
		"/admin/activity/events/e1":              {"orderId", "tenant", "Dispatch jobs"},
		"/admin/activity/jobs/j1":                {"https://sub.example/hook", "Delivery target", "busy", "subscriber unavailable"},
		"/admin/event-types?status=BOGUS":        {"Order placed"},
		"/admin/activity?since=2026-12-01T08:00": {"order/1"},
	}
	for target, wants := range pages {
		t.Run(target, func(t *testing.T) {
			doc := r.get(target, everything)
			if strings.Contains(target, "/et1") {
				wants = []string{"orders:sales:order:placed", "1.0", "Subdomain"}
			}
			must(t, doc, http.StatusOK, append([]string{"<!DOCTYPE html>", `aria-label="breadcrumb"`}, wants...)...)
			if inlineScript.MatchString(doc.body) || onAttribute.MatchString(doc.body) {
				t.Fatalf("an inline script or an on* attribute in %s", target)
			}
			if !strings.Contains(doc.header.Get("Content-Security-Policy"), "default-src 'self'") {
				t.Fatalf("no page policy on %s", target)
			}
			patch := r.do(call{target: target, perms: everything, datastar: true})
			must(t, patch, http.StatusOK, "event: datastar-patch-elements")
			if !strings.HasPrefix(patch.header.Get("Content-Type"), "text/event-stream") {
				t.Fatalf("a Datastar request got %q", patch.header.Get("Content-Type"))
			}
		})
	}
}

func TestTheShellIsTheApplicationsWithTheAdminNavigation(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.get("/admin/users", everything)
	must(t, a, http.StatusOK, "Ann Smith", `href="/admin/about"`, `href="/admin/roles"`, `href="/admin/orders"`, "Back to the application", `href="/orders"`, "Sign Out")
	mustNot(t, a, "All orders") // the application's own navigation is replaced on admin pages
	// the current section is marked, and only it
	if n := strings.Count(a.body, `aria-current="page"`); n < 1 {
		t.Fatalf("no current navigation item")
	}
	// order: the registry's, about first and the back link last
	about, users, orders, back := strings.Index(a.body, `href="/admin/about"`), strings.Index(a.body, `href="/admin/users"`), strings.Index(a.body, `href="/admin/orders"`), strings.Index(a.body, "Back to the application")
	if about >= users || users >= orders || orders >= back {
		t.Fatalf("navigation order: about %d, users %d, orders %d, back %d", about, users, orders, back)
	}
	// the admin pages are one navigation section, whose button carries the settings icon
	if !regexp.MustCompile(`(?s)class="fc-nav-section-btn".{0,700}?#i-settings"></use></svg><span class="fc-nav-label">Admin</span>`).MatchString(a.body) {
		t.Fatalf("the admin section's button has no settings icon and its label:\n%s", a.body)
	}
	// the icon of a section the sprite lacks is layout-grid; the operators-only section is listed for an operator
	op := r.do(call{target: "/admin/users", perms: everything, tier: fw.TierAnchor})
	must(t, op, http.StatusOK, `href="/admin/ops"`, "#i-layout-grid")
}

func TestTheNavigationListsOnlyWhatTheViewerMayUse(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.get("/admin/users", []string{perm("console", "view"), perm("users", "view")})
	must(t, a, http.StatusOK, `href="/admin/about"`, `href="/admin/users"`)
	mustNot(t, a, `href="/admin/roles"`, `href="/admin/activity"`, `href="/admin/config"`, `href="/admin/orders"`, `href="/admin/ops"`)
	// the operators-only section, with every permission, is not listed for a client's administrator
	mustNot(t, r.get("/admin/users", everything), `href="/admin/ops"`)
}

func TestTheIndexSendsTheViewerToTheFirstSection(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.get("/admin", everything)
	if a.status != http.StatusSeeOther || a.header.Get("Location") != "/admin/about" {
		t.Fatalf("GET /admin: %d %q", a.status, a.header.Get("Location"))
	}
	a = r.get("/admin", []string{perm("roles", "view")})
	if a.status != http.StatusSeeOther || a.header.Get("Location") != "/admin/roles" {
		t.Fatalf("GET /admin for a roles reader: %d %q", a.status, a.header.Get("Location"))
	}
	must(t, r.get("/admin", []string{"orders:orders:order:view"}), http.StatusForbidden, "Not allowed.")
	if got := r.get("/admin", nil).status; got != http.StatusUnauthorized {
		t.Fatalf("not signed in: %d", got)
	}
}

// ---- permissions hide and refuse ---------------------------------------------------------------------

func TestAPageRefusesAViewerWithoutTheSectionAndCallsNothing(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.get("/admin/roles", []string{perm("console", "view"), perm("users", "view")})
	must(t, a, http.StatusForbidden, "Not allowed.", `href="/admin/users"`)
	if n := r.platform.count("listAdminRoles"); n != 0 {
		t.Fatalf("the refused page called the operation %d times", n)
	}
	d := r.do(call{target: "/admin/roles/orders:clerk", perms: []string{perm("users", "view")}, datastar: true})
	must(t, d, http.StatusOK, "datastar-patch-elements", "Not allowed.")
	if n := r.platform.count("getAdminRole"); n != 0 {
		t.Fatalf("the refused drawer called the operation %d times", n)
	}
	// the operators-only own section: refused to a client's administrator by Page
	must(t, r.get("/admin/ops", everything), http.StatusNotFound)
}

func TestActionsAreShownOnlyWithTheirPermissionAndRefusedWithoutIt(t *testing.T) {
	r := newRig(t, rigOptions{})
	reader := []string{perm("users", "view")}
	list := r.get("/admin/users", reader)
	must(t, list, http.StatusOK, "Ann Smith")
	mustNot(t, list, "admin-invite-open", `id="admin-invite"`)
	drawer := r.do(call{target: "/admin/users/u1", perms: reader, datastar: true})
	must(t, drawer, http.StatusOK, "Ann Smith", "The invitation has not been used yet.")
	mustNot(t, drawer, "admin-resend-email", "admin-resend-link", "admin-revoke-open")

	all := r.get("/admin/users", everything)
	must(t, all, http.StatusOK, "admin-invite-open", `id="admin-invite"`, `value="orders:clerk"`)
	drawer = r.do(call{target: "/admin/users/u1", perms: everything, datastar: true})
	must(t, drawer, http.StatusOK, "admin-resend-email", "admin-resend-link", "admin-revoke-open", "/admin/users/u1/revoke")

	// only resend: no revoke
	partial := r.do(call{target: "/admin/users/u1", perms: []string{perm("users", "view"), perm("users", "resend")}, datastar: true})
	must(t, partial, http.StatusOK, "admin-resend-email")
	mustNot(t, partial, "admin-revoke-open")

	// every action route refuses without its permission and calls nothing
	for _, c := range []call{
		{method: http.MethodPost, target: "/admin/users", form: url.Values{"email": {"c@example.com"}, "name": {"C"}, "clientId": {"acme"}, "roles": {"orders:clerk"}}},
		{method: http.MethodPost, target: "/admin/users/u1/resend", form: url.Values{"link": {"false"}}},
		{method: http.MethodPost, target: "/admin/users/u1/revoke", form: url.Values{}},
	} {
		c.perms = reader
		must(t, r.do(c), http.StatusForbidden, "Not allowed.")
	}
	for _, id := range []string{"inviteAdminUser", "resendAdminInvitation", "revokeAdminInvitation"} {
		if n := r.platform.count(id); n != 0 {
			t.Fatalf("%s was called %d times by a refused action", id, n)
		}
	}
}

// ---- drawers ---------------------------------------------------------------------------------------------

func TestARecordIsADrawerPatchAndAPageOfItsOwn(t *testing.T) {
	r := newRig(t, rigOptions{})
	patch := r.do(call{target: "/admin/users/u2", perms: everything, datastar: true})
	must(t, patch, http.StatusOK, "datastar-patch-elements", "selector #admin-drawer", "mode inner", "Bob Jones", "datastar-patch-signals", `"adminSel":"u2"`)
	mustNot(t, patch, "<!DOCTYPE html>")
	if n := strings.Count(patch.body, "event: datastar-patch-elements"); n != 1 {
		t.Fatalf("%d element patches, want one", n)
	}
	page := r.get("/admin/users/u2", everything)
	must(t, page, http.StatusOK, "<!DOCTYPE html>", "Bob Jones", `<span aria-current="page" class="font-medium text-foreground">Bob Jones</span>`)
	// a list row opens the drawer by its id, which never enters the expression
	must(t, r.get("/admin/users", everything), http.StatusOK, `data-id="u2"`, `href="/admin/users/u2"`, `$adminSel = el.dataset.id; @get(el.href)`)
}

// ---- failures --------------------------------------------------------------------------------------------

func TestAPlatformFailureShowsItsMessage(t *testing.T) {
	r := newRig(t, rigOptions{})
	r.platform.fail["listAdminRoles"] = httpfw.NewError(http.StatusBadGateway, "PLATFORM_ERROR", "the application's service account needs the platform's role:view permission")
	must(t, r.get("/admin/roles", everything), http.StatusOK, "That could not be done.", "needs the platform&#39;s role:view permission")
	r.platform.fail["listAdminUsers"] = httpfw.NewError(http.StatusInternalServerError, "INTERNAL", "db at 10.0.0.1 refused")
	a := r.get("/admin/users", everything)
	must(t, a, http.StatusOK, "The request could not be completed.")
	mustNot(t, a, "10.0.0.1")
}

func TestARecordThatIsNotFoundIsAFlashInTheDrawerAndA404Page(t *testing.T) {
	r := newRig(t, rigOptions{})
	must(t, r.do(call{target: "/admin/users/nobody", perms: everything, datastar: true}), http.StatusOK,
		"there is no such record of this application", `"adminSel":""`)
	must(t, r.get("/admin/users/nobody", everything), http.StatusNotFound, "there is no such record of this application")
}

func TestAServerWhosePlatformOperationsAreNotBoundDoesNotStart(t *testing.T) {
	err := startRig(t, rigOptions{unbound: true}, &rig{t: t})
	if err == nil || !strings.Contains(err.Error(), "listAdminUsers is declared but not bound") {
		t.Fatalf("start without the stand-in routes: %v", err)
	}
}

// ---- actions -------------------------------------------------------------------------------------------

func TestTheInvitationLinkIsShownOnceAndNeverInTheList(t *testing.T) {
	r := newRig(t, rigOptions{})
	form := url.Values{"email": {"cy@example.com"}, "name": {"Cy"}, "clientId": {"acme"}, "roles": {"orders:clerk"}, "link": {"on"}}
	a := r.do(call{method: http.MethodPost, target: "/admin/users", perms: everything, datastar: true, form: form})
	must(t, a, http.StatusOK, r.platform.link, "selector #admin-dialogs", "Invitation link created.", `id="admin-list"`)
	if a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("the link's answer has Cache-Control %q", a.header.Get("Cache-Control"))
	}
	mustNot(t, r.get("/admin/users", everything), r.platform.link)
	// natively: the page with the dialog open, no-store, and no redirect that would carry it
	n := r.do(call{method: http.MethodPost, target: "/admin/users", perms: everything, form: form})
	must(t, n, http.StatusOK, "<!DOCTYPE html>", r.platform.link, `id="admin-invite-link"`)
	if n.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("the native answer has Cache-Control %q", n.header.Get("Cache-Control"))
	}
	// an invitation by mail redirects with a key, never text
	m := r.do(call{method: http.MethodPost, target: "/admin/users", perms: everything, form: url.Values{"email": {"di@example.com"}, "name": {"Di"}, "clientId": {"acme"}, "roles": {"orders:clerk"}}})
	if m.status != http.StatusSeeOther || m.header.Get("Location") != "/admin/users?done=invited" {
		t.Fatalf("invite by mail: %d %q", m.status, m.header.Get("Location"))
	}
	must(t, r.get("/admin/users?done=invited", everything), http.StatusOK, "Invitation sent.")
}

func TestAnInviteTheOperationRefusesPutsTheErrorsOnTheFields(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.do(call{method: http.MethodPost, target: "/admin/users", perms: everything, datastar: true, form: url.Values{"email": {""}, "name": {"Cy"}, "clientId": {"acme"}}})
	must(t, a, http.StatusOK, `id="admin-invite"`, `aria-invalid="true"`, "admin-invite-email-err", `value="Cy"`)
	n := r.do(call{method: http.MethodPost, target: "/admin/users", perms: everything, form: url.Values{"email": {""}, "name": {"Cy"}, "clientId": {"acme"}}})
	must(t, n, http.StatusUnprocessableEntity, "<!DOCTYPE html>", "admin-invite-email-err")
}

func TestResendAndRevoke(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.do(call{method: http.MethodPost, target: "/admin/users/u1/resend", perms: everything, datastar: true, form: url.Values{"link": {"true"}}})
	must(t, a, http.StatusOK, r.platform.link, "selector #admin-drawer", "Invitation link created.")
	if a.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("resend with a link: Cache-Control %q", a.header.Get("Cache-Control"))
	}
	b := r.do(call{method: http.MethodPost, target: "/admin/users/u1/resend", perms: everything, form: url.Values{"link": {"false"}}})
	if b.status != http.StatusSeeOther || b.header.Get("Location") != "/admin/users/u1?done=resent" {
		t.Fatalf("resend by mail: %d %q", b.status, b.header.Get("Location"))
	}
	c := r.do(call{method: http.MethodPost, target: "/admin/users/u1/revoke", perms: everything, datastar: true, form: url.Values{}})
	must(t, c, http.StatusOK, "Invitation revoked.")
	if r.platform.count("revokeAdminInvitation") != 1 {
		t.Fatalf("revoke was not called once")
	}
}

// ---- the application's own section -----------------------------------------------------------------------

func TestTheApplicationsOwnSectionRendersInTheAdminShell(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.get("/admin/orders", everything)
	must(t, a, http.StatusOK, `id="own-orders"`, `aria-label="breadcrumb"`, `href="/admin"`, "Back to the application")
	must(t, r.get("/admin/orders", []string{perm("users", "view")}), http.StatusForbidden, "Not allowed.")
}

// ---- options, words ------------------------------------------------------------------------------------------

func TestWithoutLeavesAPageToTheApplication(t *testing.T) {
	r := newRig(t, rigOptions{opts: []adminui.Option{adminui.Without(adminui.Roles)}})
	if r.pages.Serves(adminui.Roles) || !r.pages.Serves(adminui.Users) {
		t.Fatalf("Serves: roles %v, users %v", r.pages.Serves(adminui.Roles), r.pages.Serves(adminui.Users))
	}
	if got := r.get("/admin/roles", everything).status; got != http.StatusNotFound {
		t.Fatalf("a page left to the application answered %d", got)
	}
	must(t, r.get("/admin/users", everything), http.StatusOK, `href="/admin/roles"`) // still in the navigation
}

func TestNewRefusesWhatCannotWork(t *testing.T) {
	a := fw.New(app, fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard))
	web := httpfw.Declare(a)
	adm := admin.Declare(web, fw.MustApplicationCode(app))
	adm.Section(admin.NewSection("users", "Users", "/admin/people", perm("users", "view")))
	ud := fwui.Declare(a)
	_, err := a.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		mod, err := ud.Build(b)
		if err != nil {
			return nil, err
		}
		if _, err := adminui.New(mod, adm, adminui.Without("nope")); err == nil || !strings.Contains(err.Error(), "not a standard section") {
			t.Errorf("Without(nope): %v", err)
		}
		if _, err := adminui.New(mod, adm, adminui.BackTo("https://elsewhere.example")); err == nil {
			t.Error("a back path that is not local was accepted")
		}
		_, err = adminui.New(mod, adm)
		if err == nil || !strings.Contains(err.Error(), "does not serve listAdminUsers") || !strings.Contains(err.Error(), "its page is at /admin/users") {
			t.Errorf("a users section without its operations: %v", err)
		}
		if _, err := adminui.New(nil, adm); err == nil {
			t.Error("New without the UI module")
		}
		return nil, nil
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
}

func TestAfrikaansReadersGetTheAfrikaansCatalog(t *testing.T) {
	r := newRig(t, rigOptions{})
	a := r.do(call{target: "/admin/users", perms: everything, lang: "af"})
	must(t, a, http.StatusOK, `lang="af"`, "Gebruikers", "Terug na die toepassing", "Nooi gebruiker")
}

// Every admin. key the pages name exists in English and in Afrikaans (the kit's catalogs).
func TestEveryAdminKeyIsInBothCatalogs(t *testing.T) {
	keyPattern := regexp.MustCompile(`"(admin\.[A-Za-z0-9_.-]+)"`)
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	templs, _ := filepath.Glob("*.templ")
	seen := 0
	for _, f := range append(files, templs...) {
		if strings.HasSuffix(f, "_templ.go") || strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range keyPattern.FindAllStringSubmatch(string(src), -1) {
			key := m[1]
			if strings.HasSuffix(key, ".") {
				continue // a prefix completed at run time; its keys are listed below
			}
			seen++
			for _, lang := range []string{"en", "af"} {
				if !i18n.Kit().Has(lang, key) {
					t.Errorf("%s: %q is not in the %s catalog", f, key, lang)
				}
			}
		}
	}
	for _, key := range []string{"admin.users.done.resent", "admin.users.done.revoked", "admin.config.state.SET", "admin.section.activity.title"} {
		if !i18n.Kit().Has("en", key) || !i18n.Kit().Has("af", key) {
			t.Errorf("%q is missing", key)
		}
	}
	if seen < 50 {
		t.Fatalf("only %d keys found: the scan is broken", seen)
	}
}

// Every class the pages write is one the kit's stylesheet has (the fc-* classes, and the few utilities the
// kit already generates): the pages add no utility the stylesheet lacks and no colour of their own, so a
// theme's tokens style them whole.
func TestEveryClassIsInTheKitsStylesheet(t *testing.T) {
	css, err := os.ReadFile(filepath.Join("..", "..", "assets", "files", "kit.css"))
	if err != nil {
		t.Fatal(err)
	}
	classAttr := regexp.MustCompile(`class="([^"{]*)"`)
	templs, _ := filepath.Glob("*.templ")
	seen := 0
	for _, f := range templs {
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range classAttr.FindAllStringSubmatch(string(src), -1) {
			for c := range strings.FieldsSeq(m[1]) {
				seen++
				if !regexp.MustCompile(`\.` + regexp.QuoteMeta(c) + `[^\w-]`).Match(css) {
					t.Errorf("%s: the class %q is not in the kit's stylesheet", f, c)
				}
			}
		}
	}
	if seen < 20 {
		t.Fatalf("read %d classes: the pattern no longer finds the templates' classes", seen)
	}
}
