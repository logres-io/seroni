package adminui

import (
	"context"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/a-h/templ"

	"seroni.logres.io/go/ui/ds"
	"seroni.logres.io/go/ui/i18n"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
)

// The drawer every list page has, and the signal that holds the selected record.
const (
	drawerID     = "admin-drawer"
	drawerBodyID = "admin-drawer-body"
	drawerSignal = "adminSel"
	dialogsID    = "admin-dialogs"
	listRegionID = "admin-list"
)

// listQuery is a list page's filters as they came in the query string, and the cursor.
type listQuery struct {
	path    string
	filters url.Values // the active filters only, in the order the page names them
	after   string
}

func readList(r *http.Request, path string, names ...string) listQuery {
	in := r.URL.Query()
	q := listQuery{path: path, filters: url.Values{}, after: in.Get("after")}
	for _, n := range names {
		if v := strings.TrimSpace(in.Get(n)); v != "" {
			q.filters.Set(n, v)
		}
	}
	return q
}

func (q listQuery) get(name string) string { return q.filters.Get(name) }

// url is the page's address with the filters and, when given, a cursor.
func (q listQuery) url(after string) string {
	v := url.Values{}
	maps.Copy(v, q.filters)
	if after != "" {
		v.Set("after", after)
	}
	if enc := v.Encode(); enc != "" {
		return q.path + "?" + enc
	}
	return q.path
}

// clearHref is the page without filters, when a filter is active.
func (q listQuery) clearHref() string {
	if len(q.filters) == 0 {
		return ""
	}
	return q.path
}

// pager is the cursor pager's links for a page that answered next.
func (q listQuery) pager(next string) kit.CursorPagerProps {
	p := kit.CursorPagerProps{ID: "admin-pager", LinkAttrs: templ.Attributes{"data-on:click__prevent": "@get(el.href)"}}
	if q.after != "" {
		p.NewestHref = q.url("")
	}
	if next != "" {
		p.OlderHref = q.url(next)
	}
	return p
}

// operationQuery is the query of a list operation: the page size, the cursor and the named filters.
func (p *Pages) operationQuery(q listQuery, names ...string) url.Values {
	out := url.Values{"limit": {strconv.Itoa(p.size)}}
	if q.after != "" {
		out.Set("after", q.after)
	}
	for _, n := range names {
		if v := q.get(n); v != "" {
			out.Set(n, v)
		}
	}
	return out
}

// list answers a list page: the document, or for Datastar (a filter, a page of the pager) the page's
// patch and the address bar set to the list's own address.
func (p *Pages) list(w http.ResponseWriter, r *http.Request, v *viewer, title string, content templ.Component, opts ...views.PageOption) error {
	if !ds.IsDatastar(r) {
		return p.render(w, r, v, title, nil, content, opts...)
	}
	crumbs := []kit.Crumb{{Label: v.t("admin.title"), Href: Base}, {Label: p.title(v.ctx, v.section)}}
	return p.ui.Views().Stream(w, r, func(pt *views.Patches) error {
		if err := pt.Page(adminPage(crumbs, content)); err != nil {
			return err
		}
		return pt.ReplaceURL(cleanURI(r))
	})
}

// cleanURI is the request's path and query without Datastar's own parameter.
func cleanURI(r *http.Request) string {
	q := r.URL.Query()
	q.Del("datastar")
	if enc := q.Encode(); enc != "" {
		return r.URL.Path + "?" + enc
	}
	return r.URL.Path
}

// record answers a record's route: for Datastar the drawer's content patched into the page's drawer
// (or an error flash), else the record as a page of its own.
func (p *Pages) record(w http.ResponseWriter, r *http.Request, v *viewer, id, title string, f *failure, drawer, page templ.Component, opts ...views.PageOption) error {
	if ds.IsDatastar(r) {
		return p.ui.Views().Stream(w, r, func(pt *views.Patches) error {
			if f != nil {
				if err := pt.Signals(map[string]any{drawerSignal: ""}); err != nil {
					return err
				}
				return failurePatch(v, pt, f)
			}
			if err := pt.Signals(map[string]any{drawerSignal: id}); err != nil {
				return err
			}
			return pt.Inner("#"+drawerID, drawer)
		})
	}
	status := http.StatusOK
	if f != nil {
		status = f.Status
		page = failureAlert(f)
	}
	return p.render(w, r, v, title, []kit.Crumb{{Label: title}}, page, append(opts, views.WithStatus(status))...)
}

// ---- about and config --------------------------------------------------------------------------

func (p *Pages) about(w http.ResponseWriter, r *http.Request, v *viewer) error {
	res, err := p.call(r, "getAdminAbout", nil, nil, nil)
	if err != nil {
		return err
	}
	a, f := decode[aboutView](v.ctx, res)
	return p.render(w, r, v, v.t("admin.section.about.title"), nil, aboutPage(a, f))
}

var configStates = []string{"SET", "DEFAULT", "UNSET"}

func (p *Pages) config(w http.ResponseWriter, r *http.Request, v *viewer) error {
	q := readList(r, v.section.Path, "state", "q")
	if !slices.Contains(configStates, q.get("state")) {
		q.filters.Del("state")
	}
	query := url.Values{}
	for _, n := range []string{"state", "q"} {
		if val := q.get(n); val != "" {
			query.Set(n, val)
		}
	}
	res, err := p.call(r, "listAdminConfig", nil, query, nil)
	if err != nil {
		return err
	}
	c, f := decode[configView](v.ctx, res)
	return p.list(w, r, v, v.t("admin.section.config.title"), configPage(q, c, f))
}

// ---- event types and roles ---------------------------------------------------------------------

func (p *Pages) eventTypes(w http.ResponseWriter, r *http.Request, v *viewer) error {
	q := readList(r, v.section.Path, "status", "q")
	if s := q.get("status"); s != "CURRENT" && s != "ARCHIVED" {
		q.filters.Del("status")
	}
	res, err := p.call(r, "listAdminEventTypes", nil, p.operationQuery(q, "status", "q"), nil)
	if err != nil {
		return err
	}
	page, f := decode[pageOf[eventTypeView]](v.ctx, res)
	return p.list(w, r, v, v.t("admin.section.event-types.title"), eventTypesPage(q, page, f))
}

func (p *Pages) eventType(w http.ResponseWriter, r *http.Request, v *viewer) error {
	id := r.PathValue("id")
	res, err := p.call(r, "getAdminEventType", map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	d, f := decode[eventTypeDetailView](v.ctx, res)
	title := d.EventType.Code
	if f != nil {
		title = v.t("admin.event_types.drawer")
	}
	return p.record(w, r, v, id, title, f, eventTypeDrawer(d), eventTypeRecord(d))
}

func (p *Pages) roles(w http.ResponseWriter, r *http.Request, v *viewer) error {
	q := readList(r, v.section.Path, "q")
	res, err := p.call(r, "listAdminRoles", nil, p.operationQuery(q, "q"), nil)
	if err != nil {
		return err
	}
	page, f := decode[pageOf[roleView]](v.ctx, res)
	return p.list(w, r, v, v.t("admin.section.roles.title"), rolesPage(q, page, f))
}

func (p *Pages) role(w http.ResponseWriter, r *http.Request, v *viewer) error {
	name := r.PathValue("name")
	res, err := p.call(r, "getAdminRole", map[string]string{"name": name}, nil, nil)
	if err != nil {
		return err
	}
	d, f := decode[roleDetailView](v.ctx, res)
	title := d.Role.Name
	if f != nil {
		title = v.t("admin.roles.drawer")
	}
	return p.record(w, r, v, name, title, f, roleDrawer(d), roleRecord(d))
}

// ---- activity ----------------------------------------------------------------------------------

// sinceParam reads the since filter, a datetime-local value read as UTC, as RFC 3339 ("" when it is
// absent or not a time).
func sinceParam(value string) string {
	for _, layout := range []string{"2006-01-02T15:04", "2006-01-02T15:04:05", time.RFC3339} {
		if t, err := time.Parse(layout, value); err == nil {
			return t.UTC().Format(time.RFC3339)
		}
	}
	return ""
}

func (p *Pages) activity(w http.ResponseWriter, r *http.Request, v *viewer) error {
	jobs := r.URL.Query().Get("view") == "jobs"
	var q listQuery
	if jobs {
		q = readList(r, v.section.Path, "view", "status", "code", "since")
	} else {
		q = readList(r, v.section.Path, "type", "correlationId", "since")
	}
	query := p.operationQuery(q, "status", "code", "type", "correlationId")
	if since := q.get("since"); since != "" {
		if rfc := sinceParam(since); rfc != "" {
			query.Set("since", rfc)
		} else {
			q.filters.Del("since")
		}
	}
	if s := q.get("status"); s != "" && !upperWord(s) {
		q.filters.Del("status")
		query.Del("status")
	}
	op := "listAdminEvents"
	if jobs {
		op = "listAdminDispatchJobs"
	}
	res, err := p.call(r, op, nil, query, nil)
	if err != nil {
		return err
	}
	if jobs {
		page, f := decode[pageOf[dispatchJobView]](v.ctx, res)
		return p.list(w, r, v, v.t("admin.section.activity.title"), jobsPage(q, page, f))
	}
	page, f := decode[pageOf[eventView]](v.ctx, res)
	return p.list(w, r, v, v.t("admin.section.activity.title"), eventsPage(q, page, f))
}

func upperWord(s string) bool {
	for _, c := range s {
		if (c < 'A' || c > 'Z') && c != '_' {
			return false
		}
	}
	return s != ""
}

func (p *Pages) event(w http.ResponseWriter, r *http.Request, v *viewer) error {
	id := r.PathValue("id")
	res, err := p.call(r, "getAdminEvent", map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	d, f := decode[eventDetailView](v.ctx, res)
	title := d.Event.Type
	if f != nil {
		title = v.t("admin.activity.event")
	}
	return p.record(w, r, v, id, title, f, eventDrawer(d), eventRecord(d))
}

func (p *Pages) job(w http.ResponseWriter, r *http.Request, v *viewer) error {
	id := r.PathValue("id")
	res, err := p.call(r, "getAdminDispatchJob", map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	d, f := decode[dispatchJobDetailView](v.ctx, res)
	title := d.Job.Code
	if f != nil {
		title = v.t("admin.activity.job")
	}
	return p.record(w, r, v, id, title, f, jobDrawer(d), jobRecord(d))
}

// ---- helpers the templates use -------------------------------------------------------------------

// t is the render context's text for a catalog key.
func t(ctx context.Context, key string, args ...i18n.Args) string { return i18n.T(ctx, key, args...) }

// at parses an RFC 3339 instant from the wire (the zero time when it is absent or malformed).
func at(text string) time.Time {
	if text == "" {
		return time.Time{}
	}
	if v, err := time.Parse(time.RFC3339Nano, text); err == nil {
		return v
	}
	return time.Time{}
}

// shortRole is a role without the application prefix ("orders-demo:admin" is "admin").
func shortRole(role string) string {
	if _, rest, ok := strings.Cut(role, ":"); ok {
		return rest
	}
	return role
}

func recordHref(path, id string) string { return path + "/" + url.PathEscape(id) }

// yesNo is the text of a flag.
func yesNo(ctx context.Context, b bool) string {
	if b {
		return t(ctx, "admin.yes")
	}
	return t(ctx, "admin.no")
}

// rowID is a record id made safe for an element id: anything outside [A-Za-z0-9_-] becomes "-".
func rowID(id string) string {
	b := []byte(id)
	for i, c := range b {
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '_' && c != '-' {
			b[i] = '-'
		}
	}
	return string(b)
}

// withSummary adds the pager's summary: how many rows the page shows.
func withSummary(ctx context.Context, p kit.CursorPagerProps, rows int) kit.CursorPagerProps {
	p.Summary = t(ctx, "admin.pager.rows", i18n.Args{"count": rows})
	return p
}

func itoa(i int) string { return strconv.Itoa(i) }

func contains(list []string, s string) bool { return slices.Contains(list, s) }
