package logres_test

import (
	"encoding/json/v2"
	"fmt"
	"maps"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"

	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/logres"
)

// TestSyncBodiesVectors runs conformance/flowcatalyst/sync-bodies.json: for each case the
// application is declared with the real declaring API from the vector's neutral definitions, the
// real sync runs against the fake platform, and the requests it sends (method, path, JSON body;
// the token request is not one of them) are compared with expect.requests as a set keyed by
// method and path, plus the precedence pairs of expect.order. Cases in `undecided` are not run.
// The test fails on an empty vector, on a member of the input it has no way to declare, and on a
// request the vector does not list.
func TestSyncBodiesVectors(t *testing.T) {
	var raw map[string]any
	conformance.ReadJSON(t, "flowcatalyst/sync-bodies.json", &raw)
	top := newMembers(t, "vector", raw)
	if top.str("description") == "" || top.str("howToRun") == "" {
		t.Fatal("the vector needs a description and howToRun")
	}
	cases := top.list("cases")
	undecided := top.list("undecided")
	absent := readAbsentEquals(t, top.object("absentEquals"))
	for _, d := range top.list("allowedDifferences") {
		// Go applies none of them (they are Java's); the shape is checked
		for _, k := range []string{"language", "difference", "drop", "reason"} {
			if d.str(k) == "" {
				t.Errorf("an allowed difference lacks %s", k)
			}
		}
		d.end()
	}
	top.end()
	if len(cases) == 0 {
		t.Fatal("no cases")
	}
	for _, u := range undecided {
		// not run: the shape is checked so a question is never lost
		for _, k := range []string{"name", "question"} {
			if u.str(k) == "" {
				t.Errorf("an undecided entry lacks %s", k)
			}
		}
		u.drop("application", "definitions", "observedGo", "note")
		u.end()
	}
	for _, c := range cases {
		name := c.str("name")
		t.Run(name, func(t *testing.T) {
			app := c.object("application")
			defs := c.object("definitions")
			exp := c.object("expect")
			c.end()
			wantReqs := exp.list("requests")
			order := exp.pairs("order")
			exp.end()
			want := map[string]any{}
			var wantKeys []string
			for _, r := range wantReqs {
				method, path := r.str("method"), r.str("path")
				key := method + " " + path
				if _, dup := want[key]; dup {
					t.Fatalf("the vector lists %s twice", key)
				}
				want[key] = absent.strip(resourceOf(path), r.value("body"))
				wantKeys = append(wantKeys, key)
				r.end()
			}
			got := syncBodiesRun(t, app.m, defs.m)
			gotBodies := map[string]any{}
			var gotKeys []string
			for _, g := range got {
				key := g.method + " " + g.path
				if err := absent.checkQuery(resourceOf(g.path), g.query); err != nil {
					t.Errorf("%s: %v", key, err)
				}
				if _, dup := gotBodies[key]; dup {
					t.Errorf("%s was sent twice", key)
				}
				gotBodies[key] = absent.strip(resourceOf(g.path), g.body)
				gotKeys = append(gotKeys, key)
			}
			for _, k := range gotKeys {
				if _, listed := want[k]; !listed {
					t.Errorf("request %s is not in the vector; body %s", k, mustJSON(gotBodies[k]))
				}
			}
			for _, k := range wantKeys {
				g, sent := gotBodies[k]
				switch {
				case !sent:
					t.Errorf("request %s is in the vector and was not sent", k)
				case !reflect.DeepEqual(g, want[k]):
					t.Errorf("%s\n  got  %s\n  want %s", k, mustJSON(g), mustJSON(want[k]))
				}
			}
			position := func(resource string) int {
				for i, g := range got {
					if strings.HasSuffix(g.path, "/"+resource+"/sync") {
						return i
					}
				}
				return -1
			}
			for _, p := range order {
				a, b := position(p[0]), position(p[1])
				if a >= 0 && b >= 0 && a > b {
					t.Errorf("%s was sent after %s; it must come first", p[0], p[1])
				}
			}
		})
	}
}

// absentEquals is the vector's list of members and query parameters whose zero value equals
// absence (see the vector's description).
type absentEquals struct {
	members []absentMember
	query   []absentQuery
}

type absentMember struct {
	resource, list, member string // list is "" for a member at the top of the body
	value                  any
}

type absentQuery struct{ resource, parameter, value string }

var memberPath = regexp.MustCompile(`^(?:([A-Za-z]+)\[\]\.)?([A-Za-z]+)$`)

func readAbsentEquals(t testing.TB, o *members) *absentEquals {
	t.Helper()
	a := &absentEquals{}
	for _, e := range o.list("members") {
		m := memberPath.FindStringSubmatch(e.str("member"))
		if m == nil {
			t.Fatalf("absentEquals: a member path this test does not understand: %v", e.m)
		}
		var val any
		switch v := e.value("value").(type) {
		case bool:
			if v {
				t.Fatalf("absentEquals: only false equals absence for a boolean: %v", e.m)
			}
			val = v
		case []any:
			if len(v) != 0 {
				t.Fatalf("absentEquals: only [] equals absence for a list: %v", e.m)
			}
			val = v
		default:
			t.Fatalf("absentEquals: a value this test does not understand (only false and []): %v", e.m)
		}
		a.members = append(a.members, absentMember{resource: e.str("resource"), list: m[1], member: m[2], value: val})
		e.drop("source")
		e.end()
	}
	for _, e := range o.list("query") {
		q := absentQuery{resource: e.str("resource"), parameter: e.str("parameter"), value: e.str("value")}
		if q.parameter != "removeUnlisted" || q.value != "false" {
			t.Fatalf("absentEquals: a query entry this test does not understand: %+v", q)
		}
		a.query = append(a.query, q)
		e.drop("source")
		e.end()
	}
	o.drop("notListed")
	o.end()
	if len(a.members) == 0 || len(a.query) == 0 {
		t.Fatal("absentEquals is empty")
	}
	return a
}

// strip removes, from a body of the resource, every listed member that carries its listed value.
func (a *absentEquals) strip(resource string, body any) any {
	b, ok := body.(map[string]any)
	if !ok {
		return body
	}
	out := maps.Clone(b)
	for _, m := range a.members {
		if m.resource != resource {
			continue
		}
		if m.list == "" {
			if v, has := out[m.member]; has && reflect.DeepEqual(v, m.value) {
				delete(out, m.member)
			}
			continue
		}
		items, isList := out[m.list].([]any)
		if !isList {
			continue
		}
		cloned := make([]any, len(items))
		for i, it := range items {
			im, isObj := it.(map[string]any)
			if !isObj {
				cloned[i] = it
				continue
			}
			im = maps.Clone(im)
			if v, has := im[m.member]; has && reflect.DeepEqual(v, m.value) {
				delete(im, m.member)
			}
			cloned[i] = im
		}
		out[m.list] = cloned
	}
	return out
}

// checkQuery accepts an empty query string, or one made only of listed pairs of the resource.
func (a *absentEquals) checkQuery(resource, raw string) error {
	if raw == "" {
		return nil
	}
	vals, err := url.ParseQuery(raw)
	if err != nil {
		return fmt.Errorf("query string %q does not parse: %w", raw, err)
	}
	for k, vs := range vals {
		for _, v := range vs {
			if !slices.ContainsFunc(a.query, func(q absentQuery) bool { return q.resource == resource && q.parameter == k && q.value == v }) {
				return fmt.Errorf("query string %q: %s=%s does not equal absence for %s", raw, k, v, resource)
			}
		}
	}
	return nil
}

// resourceOf is the path segment before /sync.
func resourceOf(path string) string {
	parts := strings.Split(strings.TrimSuffix(path, "/sync"), "/")
	return parts[len(parts)-1]
}

type sentRequest struct {
	method, path, query string
	body                any
}

// syncBodiesRun declares the application, runs the sync against the fake platform and returns the
// requests it made, in order, without the token request.
func syncBodiesRun(t *testing.T, app, defs map[string]any) []sentRequest {
	t.Helper()
	a := newMembers(t, "application", app)
	env := map[string]string{"FLOWCATALYST_APPLICATION": a.str("code")}
	if base := a.str("subscriptionTargetBaseUrl"); base != "" {
		env["FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL"] = base
	}
	if p := a.str("receiversPath"); p != "" {
		env["FLOWCATALYST_RECEIVERS_PATH"] = p
	}
	handlers := a.strs("handlers")
	a.end()
	o := rigOptions{env: env, define: func(d *logres.Declared) { declareSyncBodies(t, d, defs) }}
	if len(handlers) > 0 {
		o.locks = true
		o.register = func(fc *logres.Platform) error {
			for _, code := range handlers {
				if err := fc.Receivers().OnScheduledJob(code, logres.JobOptions{}, okJob); err != nil {
					return err
				}
			}
			return nil
		}
	}
	r := startRig(t, o)
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatalf("sync: %v", err)
	}
	var out []sentRequest
	for _, rec := range r.platform.requests() {
		if rec.path == "/oauth/token" {
			continue
		}
		var body any
		if err := json.Unmarshal([]byte(rec.body), &body); err != nil {
			t.Fatalf("%s %s: body is not JSON: %v\n%s", rec.method, rec.path, err, rec.body)
		}
		out = append(out, sentRequest{method: rec.method, path: rec.path, query: rec.query, body: body})
	}
	return out
}

// declareSyncBodies declares the vector's neutral definitions with the real declaring API. A
// category or a member it does not know fails the test.
func declareSyncBodies(t testing.TB, d *logres.Declared, defs map[string]any) {
	t.Helper()
	m := newMembers(t, "definitions", defs)
	b := d.Definitions("vector")
	for _, p := range m.list("permissions") {
		b.Permission(p.str("code"), p.str("description"))
		p.end()
	}
	for _, e := range m.list("eventTypes") {
		b.EventType(e.str("code"), e.str("name"), e.str("description"))
		e.end()
	}
	for _, r := range m.list("roles") {
		role := logres.NewRole(r.str("name"), r.strs("permissions")...)
		role.DisplayName, role.Description = r.str("displayName"), r.str("description")
		if r.boolean("clientManaged") {
			role = role.WithClientManaged()
		}
		r.end()
		b.Role(role)
	}
	for _, c := range m.list("connections") {
		b.ConnectionOf(logres.Connection{Code: c.str("code"), Name: c.str("name"), Description: c.str("description")})
		c.end()
	}
	for _, p := range m.list("dispatchPools") {
		b.DispatchPool(logres.DispatchPool{
			Code: p.str("code"), Name: p.str("name"), Description: p.str("description"),
			Concurrency: p.integer("concurrency"), RateLimit: p.integer("rateLimit"),
		})
		p.end()
	}
	for _, s := range m.list("subscriptions") {
		sub := logres.NewSubscription(s.str("code"), s.str("name"), s.str("target"), s.strs("eventTypes")...)
		sub.Description = s.str("description")
		if code := s.str("connectionCode"); code != "" {
			if s.boolean("sharedConnection") {
				sub = sub.ViaSharedConnection(code)
			} else {
				sub = sub.ViaConnection(code)
			}
		} else if s.boolean("sharedConnection") {
			t.Fatalf("subscription %v: sharedConnection without connectionCode", s.m["code"])
		}
		if pool := s.str("dispatchPoolCode"); pool != "" {
			sub = sub.InPool(pool)
		}
		if mode := s.str("mode"); mode != "" {
			sub = sub.WithMode(logres.DeliveryMode(mode))
		}
		sub.MaxRetries, sub.TimeoutSeconds = s.integer("maxRetries"), s.integer("timeoutSeconds")
		sub.DataOnly = s.boolean("dataOnly")
		s.end()
		b.Subscription(sub)
	}
	for _, p := range m.list("processes") {
		b.Process(logres.Process{
			Code: p.str("code"), Name: p.str("name"), Description: p.str("description"),
			Body: p.str("body"), DiagramType: p.str("diagramType"), Tags: p.strs("tags"),
		})
		p.end()
	}
	for _, j := range m.list("scheduledJobs") {
		job := logres.NewScheduledJob(j.str("code"), j.str("name"), j.strs("crons")...)
		job.Description = j.str("description")
		job = job.InZone(j.str("timezone"))
		if payload, ok := j.optional("payload"); ok {
			job = job.WithPayload(payload)
		}
		job = job.AllowingConcurrent(j.boolean("concurrent")).Tracking(j.boolean("tracksCompletion"))
		job = job.WithTimeout(j.integer("timeoutSeconds")).WithDeliveryAttempts(j.integer("deliveryMaxAttempts"))
		job = job.Targeting(j.str("targetUrl"))
		j.end()
		b.ScheduledJob(job)
	}
	for _, doc := range m.list("docs") {
		b.DocsOf(logres.Doc{Slug: doc.str("slug"), Content: doc.str("content"), Title: doc.str("title")})
		doc.end()
	}
	m.end()
}

// members reads the members of one JSON object, removing each as it is read, so end() reports
// every member the test did not know how to use.
type members struct {
	t     testing.TB
	where string
	m     map[string]any
}

func newMembers(t testing.TB, where string, v any) *members {
	t.Helper()
	m, ok := v.(map[string]any)
	if !ok {
		t.Fatalf("%s is not a JSON object", where)
	}
	return &members{t: t, where: where, m: m}
}

func (o *members) take(k string) (any, bool) {
	v, ok := o.m[k]
	delete(o.m, k)
	return v, ok
}

func (o *members) str(k string) string {
	o.t.Helper()
	v, ok := o.take(k)
	if !ok {
		return ""
	}
	s, isString := v.(string)
	if !isString {
		o.t.Fatalf("%s.%s is not a string", o.where, k)
	}
	return s
}

func (o *members) boolean(k string) bool {
	o.t.Helper()
	v, ok := o.take(k)
	if !ok {
		return false
	}
	b, isBool := v.(bool)
	if !isBool {
		o.t.Fatalf("%s.%s is not a boolean", o.where, k)
	}
	return b
}

func (o *members) integer(k string) int {
	o.t.Helper()
	v, ok := o.take(k)
	if !ok {
		return 0
	}
	f, isNumber := v.(float64)
	if !isNumber || f != float64(int(f)) {
		o.t.Fatalf("%s.%s is not an integer", o.where, k)
	}
	return int(f)
}

func (o *members) strs(k string) []string {
	o.t.Helper()
	v, ok := o.take(k)
	if !ok {
		return nil
	}
	list, isList := v.([]any)
	if !isList {
		o.t.Fatalf("%s.%s is not a list", o.where, k)
	}
	out := make([]string, 0, len(list))
	for _, x := range list {
		s, isString := x.(string)
		if !isString {
			o.t.Fatalf("%s.%s has a member that is not a string", o.where, k)
		}
		out = append(out, s)
	}
	return out
}

func (o *members) optional(k string) (any, bool) { return o.take(k) }

func (o *members) value(k string) any {
	o.t.Helper()
	v, ok := o.take(k)
	if !ok {
		o.t.Fatalf("%s lacks %s", o.where, k)
	}
	return v
}

func (o *members) object(k string) *members {
	o.t.Helper()
	return newMembers(o.t, o.where+"."+k, o.value(k))
}

func (o *members) list(k string) []*members {
	o.t.Helper()
	v, ok := o.take(k)
	if !ok {
		return nil
	}
	list, isList := v.([]any)
	if !isList {
		o.t.Fatalf("%s.%s is not a list", o.where, k)
	}
	out := make([]*members, 0, len(list))
	for i, x := range list {
		out = append(out, newMembers(o.t, fmt.Sprintf("%s.%s[%d]", o.where, k, i), x))
	}
	return out
}

func (o *members) pairs(k string) [][2]string {
	o.t.Helper()
	var out [][2]string
	for _, p := range o.strsList(k) {
		if len(p) != 2 {
			o.t.Fatalf("%s.%s: a pair needs two names", o.where, k)
		}
		out = append(out, [2]string{p[0], p[1]})
	}
	return out
}

func (o *members) strsList(k string) [][]string {
	o.t.Helper()
	v, ok := o.take(k)
	if !ok {
		return nil
	}
	list, _ := v.([]any)
	var out [][]string
	for _, x := range list {
		inner, _ := x.([]any)
		var row []string
		for _, y := range inner {
			s, _ := y.(string)
			row = append(row, s)
		}
		out = append(out, row)
	}
	return out
}

func (o *members) drop(keys ...string) {
	for _, k := range keys {
		delete(o.m, k)
	}
}

func (o *members) end() {
	o.t.Helper()
	if len(o.m) == 0 {
		return
	}
	keys := make([]string, 0, len(o.m))
	for k := range o.m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	o.t.Fatalf("%s has members this test does not know how to declare or read: %s", o.where, strings.Join(slices.Clone(keys), ", "))
}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf("%v", v)
	}
	return string(b)
}
