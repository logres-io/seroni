// Package adminui is the admin area of a server-rendered service (admin-ui contract): the shell and
// the pages of the framework's admin sections (about, config, event types, roles, users, activity),
// rendered with the kit and Datastar over the sections' typed operations, which each page calls in
// process (httpfw.CallOperation) with the request's Context. The operations keep every rule: their
// permission check, the platform modules' confinement and their error mapping; the pages add no
// second path to the data and do not depend on the platform modules.
//
//	adm := admin.Declare(web, app.Code())          // declaring; sections added by their packages
//	...
//	mod, err := ui.Build(b, fwui.WithViews(views.WithShell(shellFor)))
//	pages, err := adminui.New(mod, adm, adminui.BackTo("/orders"))
//	srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{mod.Routes(), adminRoutes, pages.Routes(), ...})
//
// A page is mounted for each standard section the registry has; the application's own sections keep
// their own pages and render them in the admin shell with [Pages.Page].
package adminui

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/a-h/templ"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ui/ds"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/i18n"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
)

// The ids of the standard sections, which this package has pages for.
const (
	About      = "about"
	Config     = "config"
	EventTypes = "event-types"
	Roles      = "roles"
	Users      = "users"
	Activity   = "activity"
	Workflows  = "workflows"
)

// Base is the admin area's path; every section's path is it or under it (admin contract section 2).
const Base = admin.PathPrefix

// DefaultPageSize is the rows of a list page unless [PageSize] says otherwise.
const DefaultPageSize = 25

// maxResponse bounds an operation's answer kept in memory (a page of 200 events with their payloads
// stays far below it).
const maxResponse = 8 << 20

var standardIDs = []string{About, Config, EventTypes, Roles, Users, Activity, Workflows}

// standardIcons are the sprite's icons of the standard sections.
var standardIcons = map[string]string{
	About: "info", Config: "settings", EventTypes: "zap", Roles: "key-round", Users: "users", Activity: "history", Workflows: "git-branch",
}

// required are the operations a standard section must serve for its page.
var required = map[string][]string{
	About:      {"getAdminAbout"},
	Config:     {"listAdminConfig"},
	EventTypes: {"listAdminEventTypes", "getAdminEventType"},
	Roles:      {"listAdminRoles", "getAdminRole"},
	Users:      {"listAdminUsers", "getAdminUser", "listAdminInvitations"},
	Activity:   {"listAdminEvents", "getAdminEvent", "listAdminDispatchJobs", "getAdminDispatchJob"},
	Workflows:  {"listAdminWorkflows", "getAdminWorkflow"},
}

// Option changes how [New] builds the pages.
type Option func(*config)

type config struct {
	back    string
	size    int
	without []string
}

// BackTo sets the link out of the admin area, "Back to the application" (default "/"). It must be a
// local path.
func BackTo(path string) Option { return func(c *config) { c.back = path } }

// PageSize sets the rows of a list page (default 25; clamped to 1 to 200, as the operations clamp).
func PageSize(rows int) Option { return func(c *config) { c.size = rows } }

// Without names standard sections whose page the application serves itself: no route is mounted for
// them, and the section stays in the navigation, so the application's page answers at the section's
// path (render it with [Pages.Page]).
func Without(ids ...string) Option {
	return func(c *config) { c.without = append(c.without, ids...) }
}

// Pages is the admin area's pages, from [New].
type Pages struct {
	ui       *fwui.Module
	back     string
	size     int
	sections []admin.Section
	ops      map[string]httpfw.Described
	served   map[string]bool
	routes   *httpfw.Routes
}

// New builds the pages over the UI module and the admin registry. Call it in the build function,
// after every package declared its sections. It fails on a back path that is not local, an id given
// to [Without] that is not a standard section, and a standard section that lacks an operation its page
// needs (a section registered under a standard id must be the framework's).
func New(ui *fwui.Module, adm *admin.Declared, opts ...Option) (*Pages, error) {
	if ui == nil || adm == nil {
		return nil, errors.New("adminui: New needs the UI module and the admin registry")
	}
	c := config{back: "/", size: DefaultPageSize}
	for _, o := range opts {
		o(&c)
	}
	if !ds.IsLocalPath(c.back) {
		return nil, fmt.Errorf("adminui: the back path %q is not a local path", c.back)
	}
	for _, id := range c.without {
		if !slices.Contains(standardIDs, id) {
			return nil, fmt.Errorf("adminui: Without(%q): not a standard section (%s)", id, strings.Join(standardIDs, ", "))
		}
	}
	p := &Pages{
		ui: ui, back: c.back, size: max(1, min(admin.MaxLimit, c.size)), sections: adm.Sections(),
		ops: map[string]httpfw.Described{}, served: map[string]bool{}, routes: httpfw.NewRoutes("admin-ui"),
	}
	for _, s := range p.sections {
		for _, op := range s.Operations {
			if id := op.Info().ID; id != "" {
				p.ops[id] = op
			}
		}
	}
	var problems []string
	for _, s := range p.sections {
		needs, ok := required[s.ID]
		if !ok || slices.Contains(c.without, s.ID) {
			continue
		}
		if s.Path != sectionPath(s.ID) {
			problems = append(problems, "section '"+s.ID+"' has the path "+s.Path+", but its page is at "+sectionPath(s.ID))
		}
		for _, id := range needs {
			if !serves(s, id) {
				problems = append(problems, "section '"+s.ID+"' does not serve "+id)
			}
		}
		p.served[s.ID] = true
	}
	if len(problems) > 0 {
		return nil, errors.New("adminui: " + strings.Join(problems, "; "))
	}
	p.register()
	return p, nil
}

func serves(s admin.Section, opID string) bool {
	return slices.ContainsFunc(s.Operations, func(op httpfw.Described) bool { return op.Info().ID == opID })
}

// Routes is the pages' route table. Pass it among the tables of httpfw.NewServer, in the server that
// also serves the admin operations (the pages call them in process).
func (p *Pages) Routes() *httpfw.Routes { return p.routes }

// Serves reports whether a page of this package answers for the section.
func (p *Pages) Serves(id string) bool { return p.served[id] }

func (p *Pages) register() {
	rt := p.routes
	rt.HandleContext("GET "+Base, p.index)
	page := func(id, pattern string, h pageHandler, opts ...httpfw.RouteOption) {
		if p.served[id] {
			rt.HandleContext(pattern, p.gate(id, h), opts...)
		}
	}
	form := httpfw.AcceptForms()
	page(About, "GET /admin/about", p.about)
	page(Config, "GET /admin/config", p.config)
	page(EventTypes, "GET /admin/event-types", p.eventTypes)
	page(EventTypes, "GET /admin/event-types/{id}", p.eventType)
	page(Roles, "GET /admin/roles", p.roles)
	page(Roles, "GET /admin/roles/{name}", p.role)
	page(Users, "GET /admin/users", p.users)
	page(Users, "GET /admin/users/{id}", p.user)
	page(Users, "POST /admin/users", p.invite, form)
	page(Users, "POST /admin/users/{id}/resend", p.resend, form)
	page(Users, "POST /admin/users/{id}/revoke", p.revoke, form)
	page(Activity, "GET /admin/activity", p.activity)
	page(Activity, "GET /admin/activity/events/{id}", p.event)
	page(Activity, "GET /admin/activity/jobs/{id}", p.job)
	page(Workflows, "GET /admin/workflows", p.workflows)
	page(Workflows, "GET /admin/workflows/{id}", p.workflow)
	page(Workflows, "POST /admin/workflows/{id}/retry", p.workflowRetry, form)
	page(Workflows, "POST /admin/workflows/{id}/wake", p.workflowWake, form)
	page(Workflows, "POST /admin/workflows/{id}/cancel", p.workflowCancel, form)
	page(Workflows, "POST /admin/workflows/{id}/payload", p.workflowPayload, form)
}

// pageHandler serves one route of a section, for a viewer the gate let through.
type pageHandler func(w http.ResponseWriter, r *http.Request, v *viewer) error

// viewer is one request on a section's route: the request's Context and the render context (its
// locale), and the section.
type viewer struct {
	cx      fw.Context
	ctx     context.Context
	section admin.Section
}

// t is the viewer's text for a catalog key.
func (v *viewer) t(key string, args ...i18n.Args) string { return i18n.T(v.ctx, key, args...) }

// gate lets through a viewer who may use the section (admin contract section 3, layer 2) and refuses
// anyone else before an operation is called.
func (p *Pages) gate(id string, h pageHandler) httpfw.ContextHandlerFunc {
	return func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
		s, ok := p.visible(cx, id)
		if !ok {
			return p.refuse(w, r, cx)
		}
		return h(w, r, &viewer{cx: cx, ctx: p.ui.Views().Context(r), section: s})
	}
}

// visible is the section with this id when the viewer may use it.
func (p *Pages) visible(cx fw.Context, id string) (admin.Section, bool) {
	for _, s := range admin.VisibleTo(p.sections, cx) {
		if s.ID == id {
			return s, true
		}
	}
	return admin.Section{}, false
}

// can reports whether the viewer holds the permission of an operation (an action's control is shown
// only then, and its route checks it again). An operation the registry does not have cannot be used.
func (p *Pages) can(cx fw.Context, opID string) bool {
	op, ok := p.ops[opID]
	if !ok {
		return false
	}
	info := op.Info()
	if info.OperatorsOnly && !cx.IsPlatformOperator() {
		return false
	}
	return !info.Permission.IsZero() && cx.HasPermission(info.Permission)
}

// index sends the viewer to the first section they may use, about first.
func (p *Pages) index(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	visible := admin.VisibleTo(p.sections, cx)
	if len(visible) == 0 {
		return p.refuse(w, r, cx)
	}
	target := visible[0].Path
	for _, s := range visible {
		if s.ID == About {
			target = s.Path
			break
		}
	}
	if ds.IsDatastar(r) {
		return p.ui.Views().Stream(w, r, func(pt *views.Patches) error { return pt.Redirect(target) })
	}
	w.Header().Set("Location", target)
	w.WriteHeader(http.StatusSeeOther)
	return nil
}

// refuse answers a viewer who may not use what they asked for: 403 with a page that says so (a
// Datastar request: an error flash), in the admin shell with what the viewer may use.
func (p *Pages) refuse(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	ctx := p.ui.Views().Context(r)
	if ds.IsDatastar(r) {
		return p.ui.Views().Stream(w, r, func(pt *views.Patches) error {
			return pt.Flash(kit.FlashError, i18n.T(ctx, "admin.refused.title"), i18n.T(ctx, "admin.refused.detail"))
		})
	}
	return p.ui.Views().Page(w, r, i18n.T(ctx, "admin.refused.title"), refusedPage(),
		views.WithStatus(http.StatusForbidden), views.WithShellEdit(p.shellEdit(r, cx)))
}

// Page renders a page of one of the application's own admin sections in the admin shell, with the
// breadcrumbs "Admin" and the section. The viewer must be able to use the section (its permission,
// and a platform operator for an operators-only section); anyone else gets the refusal (403).
func (p *Pages) Page(w http.ResponseWriter, r *http.Request, cx fw.Context, sectionID, title string, content templ.Component, opts ...views.PageOption) error {
	s, ok := p.visible(cx, sectionID)
	if !ok {
		return p.refuse(w, r, cx)
	}
	v := &viewer{cx: cx, ctx: p.ui.Views().Context(r), section: s}
	return p.render(w, r, v, title, nil, content, opts...)
}

// render answers with a page of a section: the breadcrumbs (Admin, the section, then extra), the
// content, in the admin shell.
func (p *Pages) render(w http.ResponseWriter, r *http.Request, v *viewer, title string, extra []kit.Crumb, content templ.Component, opts ...views.PageOption) error {
	section := kit.Crumb{Label: p.title(v.ctx, v.section), Href: v.section.Path}
	tail := slices.Clone(extra)
	if n := len(tail); n > 0 {
		tail[n-1].Href = "" // the last crumb is the page itself
	} else {
		section.Href = ""
	}
	crumbs := append([]kit.Crumb{{Label: v.t("admin.title"), Href: Base}, section}, tail...)
	opts = append(slices.Clone(opts), views.WithShellEdit(p.shellEdit(r, v.cx)))
	return p.ui.Views().Page(w, r, title, adminPage(crumbs, content), opts...)
}

func (p *Pages) shellEdit(r *http.Request, cx fw.Context) func(kit.AppShellProps) kit.AppShellProps {
	nav := p.Navigation(r, cx)
	return func(sp kit.AppShellProps) kit.AppShellProps {
		sp.Nav = nav
		return sp
	}
}

// Navigation is the admin area's navigation for the request (admin-ui contract section 4): a section
// (the kit's labelled group, with the settings icon) with each page the viewer may use, in registration
// order, the one the request is in marked current, and a last group with the link back to the application. The admin pages put it in the
// kit's shell themselves; an application with its own shell component puts it there.
func (p *Pages) Navigation(r *http.Request, cx fw.Context) []kit.NavGroup {
	ctx := p.ui.Views().Context(r)
	var items []kit.NavItem
	for _, s := range admin.VisibleTo(p.sections, cx) {
		items = append(items, kit.NavItem{
			Label: p.title(ctx, s), Href: s.Path, Icon: p.icon(s),
			Current: r.URL.Path == s.Path || strings.HasPrefix(r.URL.Path, s.Path+"/"),
		})
	}
	return []kit.NavGroup{
		{Label: i18n.T(ctx, "admin.title"), Icon: "settings", Items: items},
		{Items: []kit.NavItem{{Label: i18n.T(ctx, "admin.back"), Href: p.back, Icon: "arrow-left"}}},
	}
}

// title is a section's navigation title: the catalog's for a standard section, the registered one for
// any other.
func (p *Pages) title(ctx context.Context, s admin.Section) string {
	if slices.Contains(standardIDs, s.ID) {
		return i18n.T(ctx, "admin.section."+s.ID+".title")
	}
	return s.Title
}

// icon is a section's icon in the sprite: the standard section's own, else the registered Lucide name
// when the sprite has it, else layout-grid.
func (p *Pages) icon(s admin.Section) string {
	if icon, ok := standardIcons[s.ID]; ok {
		return icon
	}
	name := strings.TrimPrefix(s.Icon, "i-lucide-")
	if name != "" && p.ui.Assets().HasIcon(name) {
		return name
	}
	return "layout-grid"
}

// ---- calling the operations -----------------------------------------------------------------------

// failure is how an operation refused or failed, as a page shows it.
type failure struct {
	Status  int
	Code    string
	Message string
	Details map[string]string
}

// call runs an operation of the registry in process with the request's Context. An operation that is
// not registered or not bound in the server is a wiring defect: an error, which the framework answers
// with 500 and logs.
func (p *Pages) call(r *http.Request, opID string, path map[string]string, query url.Values, body any) (httpfw.OperationResult, error) {
	op, ok := p.ops[opID]
	if !ok {
		return httpfw.OperationResult{}, fmt.Errorf("adminui: the admin registry has no operation %s", opID)
	}
	var b []byte
	if body != nil {
		var err error
		if b, err = json.Marshal(body); err != nil {
			return httpfw.OperationResult{}, err
		}
	}
	res, err := httpfw.CallOperation(r, op, httpfw.OperationCall{Path: path, Query: query, Body: b, MaxResponse: maxResponse})
	if errors.Is(err, httpfw.ErrNotBound) {
		return res, fmt.Errorf("adminui: the operation %s is not served by this server: give its module's routes to the server of the admin pages", opID)
	}
	return res, err
}

// platformCodes are the 5xx answers whose message is written to be shown (admin contract section 11,
// rule 3; platform-config contract section 4).
var platformCodes = []string{"PLATFORM_ERROR", "PLATFORM_UNAVAILABLE", "PLATFORM_FORBIDDEN", "PLATFORM_NOT_CONFIGURED"}

// decode reads an operation's answer: the value for a 2xx, else the failure as the page shows it.
func decode[T any](ctx context.Context, res httpfw.OperationResult) (T, *failure) {
	var out T
	if res.Status >= 200 && res.Status < 300 && !res.TooLarge {
		if len(res.Body) == 0 || json.Unmarshal(res.Body, &out) == nil {
			return out, nil
		}
	}
	return out, failureOf(ctx, res)
}

func failureOf(ctx context.Context, res httpfw.OperationResult) *failure {
	var env struct {
		Error   string            `json:"error"`
		Message string            `json:"message"`
		Details map[string]string `json:"details"`
	}
	_ = json.Unmarshal(res.Body, &env)
	f := &failure{Status: res.Status, Code: env.Error, Message: env.Message, Details: env.Details}
	shown := (res.Status >= 400 && res.Status < 500) || slices.Contains(platformCodes, env.Error)
	if !shown || f.Message == "" {
		f.Status = max(f.Status, http.StatusInternalServerError)
		f.Message, f.Details = i18n.T(ctx, "admin.failure.generic"), nil
	}
	return f
}

// failurePatch reports a failure of an action as an error flash on a Datastar stream.
func failurePatch(v *viewer, pt *views.Patches, f *failure) error {
	return pt.Flash(kit.FlashError, v.t("admin.failure.title"), f.Message)
}
