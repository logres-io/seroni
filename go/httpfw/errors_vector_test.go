package httpfw_test

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/usecase"
)

// This file runs conformance/http/errors.json: the answer a client receives when a request is
// refused or fails (http contract sections 2 to 7 and 13.3, write-path contract section 5). The
// vector's `fixture` is built here with the real httpfw API; every case runs in process.

const errorsVectorFile = "http/errors.json"

// ---- the vector's shape ------------------------------------------------------------------------

type errorsVector struct {
	Description string               `json:"description"`
	HowToRun    string               `json:"howToRun"`
	Fixture     errorsFixture        `json:"fixture"`
	Cases       []errorsCase         `json:"cases"`
	Undecided   []errorsUndecidedRow `json:"undecided"`
}

type errorsFixture struct {
	Description string        `json:"description"`
	Headers     errorsHeaders `json:"testHeaders"`
	Body        string        `json:"body"`
	Routes      []errorsRoute `json:"routes"`
	Fail        string        `json:"fail"`
}

type errorsHeaders struct {
	Principal   string `json:"principal"`
	Client      string `json:"client"`
	Permissions string `json:"permissions"`
	Tier        string `json:"tier"`
	Note        string `json:"note"`
}

type errorsRoute struct {
	ID           string   `json:"id"`
	Method       string   `json:"method"`
	Pattern      string   `json:"pattern"`
	Requires     string   `json:"requires"`
	Permission   string   `json:"permission"`
	PathParam    string   `json:"pathParam"`
	QueryParams  []string `json:"queryParams"`
	Body         string   `json:"body"`
	MaxBodyBytes int      `json:"maxBodyBytes"`
	Success      string   `json:"success"`
	Handler      string   `json:"handler"`
}

type errorsRequest struct {
	Method  string      `json:"method"`
	Path    string      `json:"path"`
	Headers [][2]string `json:"headers"`
	Body    string      `json:"body"`
}

type errorsCase struct {
	Name     string        `json:"name"`
	Contract string        `json:"contract"`
	Route    string        `json:"route"`
	Request  errorsRequest `json:"request"`
	Expect   errorsExpect  `json:"expect"`
}

type errorsExpect struct {
	Status  int               `json:"status"`
	Handled *bool             `json:"handled"`
	Headers map[string]string `json:"headers"`
	// exactly one of the next three
	Body  *errorsEnvelope `json:"body"`
	JSON  *jsontext.Value `json:"json"`
	Empty bool            `json:"empty"`
	// strings that must not appear anywhere in the response body
	MustNotContain []string `json:"bodyMustNotContain"`
}

type errorsEnvelope struct {
	Error     string  `json:"error"`
	Message   *string `json:"message"`
	MessageGo string  `json:"messageGo"` // Go's wording where the contract fixes none: not compared
	// at most one of the next four
	Details          map[string]string `json:"details"`
	DetailCodes      map[string]string `json:"detailCodes"`
	DetailKeys       []string          `json:"detailKeys"`
	SingleDetailCode string            `json:"singleDetailCode"`
}

type errorsUndecidedRow struct {
	Name       string         `json:"name"`
	Contract   string         `json:"contract"`
	Route      string         `json:"route"`
	Request    errorsRequest  `json:"request"`
	ObservedGo jsontext.Value `json:"observedGo"`
	Question   string         `json:"question"`
}

// ---- the fixture, built with the real API ----------------------------------------------------

type evOK struct {
	OK bool `json:"ok"`
}

type evThing struct {
	Name  string `json:"name"`
	Count int32  `json:"count"`
}

var evThingRules = validate.Of(
	validate.Field("name", func(b evThing) string { return b.Name }, validate.NotBlank(), validate.MaxLength(10)),
	validate.Field("count", func(b evThing) int32 { return b.Count }, validate.Range[int32](1, 99)),
)

var (
	evWrite = fw.MustPermission("fixture:thing:write")

	evOpenOp = httpfw.Get[evOK]("/fixture/open").ID("open").Build()
	evSecure = httpfw.Get[evOK]("/fixture/secure").ID("secure").RequiresContext().Build()
	evGuard  = httpfw.Post[evThing, evOK]("/fixture/guarded", evThingRules).ID("guarded").Permission(evWrite).Build()
	evOps    = httpfw.Get[evOK]("/fixture/operators").ID("operators").OperatorsOnly().Build()
	evCreate = httpfw.Post[evThing, evOK]("/fixture/things", evThingRules).ID("create").Build()
	evLimit  = httpfw.Post[evThing, evOK]("/fixture/limited", evThingRules).ID("limited").Build()

	evID     = httpfw.Path[int64]("id")
	evRead   = httpfw.Get[evOK]("/fixture/things/{id}").ID("read").Path(evID).Build()
	evRemove = httpfw.Delete[httpfw.NoBody]("/fixture/things/{id}").ID("remove").Path(evID).Build()

	evKind   = httpfw.Path[string]("kind")
	evCode   = httpfw.Query[string]("code").Optional()
	evMsg    = httpfw.Query[string]("message").Optional()
	evDKey   = httpfw.Query[string]("detailKey").Optional()
	evDValue = httpfw.Query[string]("detailValue").Optional()
	evFail   = httpfw.Get[evOK]("/fixture/fail/{kind}").ID("fail").Path(evKind).Query(evCode, evMsg, evDKey, evDValue).Build()

	evBoom  = httpfw.Get[evOK]("/fixture/boom").ID("boom").Build()
	evPanic = httpfw.Get[evOK]("/fixture/panic").ID("panic").Build()
)

// evFixture is the built API and the record of which routes' handlers ran.
type evFixture struct {
	d       *httpfw.Dispatcher
	mu      sync.Mutex
	handled map[string]int
}

func (f *evFixture) mark(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.handled[id]++
}

func (f *evFixture) reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	clear(f.handled)
}

func (f *evFixture) ran(id string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.handled[id] > 0
}

// evResolver is the fixture's context resolver: the test headers are the caller.
func evResolver(r *http.Request) (fw.Context, error) {
	principal := r.Header.Get("X-Test-Principal")
	if principal == "" {
		return fw.Context{}, httpfw.Unauthenticated("no credentials")
	}
	client := r.Header.Get("X-Test-Client")
	if client == "" {
		client = "acme"
	}
	cx := fw.ContextFor(fw.MustClientID(client)).WithPrincipal(fw.MustPrincipalID(principal))
	var perms []fw.Permission
	for p := range strings.SplitSeq(r.Header.Get("X-Test-Permissions"), ",") {
		if p = strings.TrimSpace(p); p != "" {
			perms = append(perms, fw.MustPermission(p))
		}
	}
	cx = cx.WithPermissions(perms...)
	if tier := r.Header.Get("X-Test-Tier"); tier != "" {
		cx = cx.WithTier(tier)
	}
	return cx, nil
}

func evFailure(kind, code, message string, details map[string]string) error {
	kinds := map[string]usecase.Kind{
		"VALIDATION": usecase.KindValidation, "AUTHORIZATION": usecase.KindAuthorization,
		"NOT_FOUND": usecase.KindNotFound, "CONFLICT": usecase.KindConflict,
		"BUSINESS_RULE": usecase.KindBusinessRule, "INTERNAL": usecase.KindInternal,
	}
	k, ok := kinds[kind]
	if !ok {
		return errors.New("the fixture has no error kind " + kind)
	}
	e := usecase.NewErrorSpec(k, usecase.MustErrorCode(code), "").WithMessage(message)
	if len(details) > 0 {
		e = e.WithDetails(details)
	}
	return e
}

func newEvFixture(t *testing.T) *evFixture {
	t.Helper()
	f := &evFixture{handled: map[string]int{}}
	ok := func(id string) func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (evOK, error) {
		return func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (evOK, error) {
			f.mark(id)
			return evOK{OK: true}, nil
		}
	}
	okBody := func(id string) func(context.Context, fw.Context, httpfw.In[evThing]) (evOK, error) {
		return func(context.Context, fw.Context, httpfw.In[evThing]) (evOK, error) {
			f.mark(id)
			return evOK{OK: true}, nil
		}
	}
	rt := httpfw.NewRoutes("fixture")
	rt.Bind(httpfw.Handle(evOpenOp, ok("open")))
	rt.Bind(httpfw.Handle(evSecure, ok("secure")))
	rt.Bind(httpfw.Handle(evGuard, okBody("guarded")))
	rt.Bind(httpfw.Handle(evOps, ok("operators")))
	rt.Bind(httpfw.Handle(evCreate, okBody("create")))
	rt.Bind(httpfw.Handle(evLimit, okBody("limited"), httpfw.MaxBody(64)))
	rt.Bind(httpfw.Handle(evRead, ok("read")))
	rt.Bind(httpfw.Handle(evRemove, func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		f.mark("remove")
		return httpfw.NoBody{}, nil
	}))
	rt.Bind(httpfw.Handle(evFail, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (evOK, error) {
		f.mark("fail")
		code, _ := evCode.Value(in.Params)
		msg, _ := evMsg.Value(in.Params)
		var details map[string]string
		if k, has := evDKey.Value(in.Params); has {
			v, _ := evDValue.Value(in.Params)
			details = map[string]string{k: v}
		}
		return evOK{}, evFailure(evKind.Value(in.Params), code, msg, details)
	}))
	rt.Bind(httpfw.Handle(evBoom, func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (evOK, error) {
		f.mark("boom")
		return evOK{}, errors.New("db down: password=hunter2")
	}))
	rt.Bind(httpfw.Handle(evPanic, func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (evOK, error) {
		f.mark("panic")
		panic("kaboom: password=hunter2")
	}))
	d, err := httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithResolver(resolverFunc(evResolver)),
		httpfw.WithLogger(slogDiscard()),
		httpfw.WithDeclared(evOpenOp, evSecure, evGuard, evOps, evCreate, evLimit, evRead, evRemove, evFail, evBoom, evPanic))
	if err != nil {
		t.Fatalf("the fixture does not compile: %v", err)
	}
	f.d = d
	return f
}

// evRoutes is the fixture's route table as this runner built it: the vector's `fixture.routes` must
// say the same, so the text a runner in another language builds from cannot drift from this one.
var evRoutes = map[string][3]string{ // id -> method, pattern, requires
	"open": {"GET", "/fixture/open", "nothing"}, "secure": {"GET", "/fixture/secure", "context"},
	"guarded": {"POST", "/fixture/guarded", "permission"}, "operators": {"GET", "/fixture/operators", "operators"},
	"create": {"POST", "/fixture/things", "nothing"}, "limited": {"POST", "/fixture/limited", "nothing"},
	"read": {"GET", "/fixture/things/{id}", "nothing"}, "remove": {"DELETE", "/fixture/things/{id}", "nothing"},
	"fail": {"GET", "/fixture/fail/{kind}", "nothing"}, "boom": {"GET", "/fixture/boom", "nothing"},
	"panic": {"GET", "/fixture/panic", "nothing"},
}

// ---- the run ---------------------------------------------------------------------------------

var errorCodeShape = regexp.MustCompile(`^[A-Z][A-Z0-9_]*: .+`)

func TestErrorAnswersMatchTheSharedVector(t *testing.T) {
	var v errorsVector
	if err := json.Unmarshal(conformance.ReadFile(t, errorsVectorFile), &v, json.RejectUnknownMembers(true)); err != nil {
		t.Fatalf("decode %s: %v", errorsVectorFile, err)
	}
	if v.Description == "" || v.HowToRun == "" {
		t.Fatal("the vector needs its description and howToRun")
	}
	if len(v.Cases) == 0 {
		t.Fatal("the vector has no cases")
	}
	if len(v.Fixture.Routes) != len(evRoutes) {
		t.Fatalf("the vector's fixture has %d routes, this runner built %d", len(v.Fixture.Routes), len(evRoutes))
	}
	routeIDs := map[string]bool{"none": true}
	for _, r := range v.Fixture.Routes {
		want, ok := evRoutes[r.ID]
		if !ok || r.Method != want[0] || r.Pattern != want[1] || r.Requires != want[2] {
			t.Errorf("fixture route %q (%s %s, requires %s) is not the route this runner built (%v)", r.ID, r.Method, r.Pattern, r.Requires, want)
		}
		routeIDs[r.ID] = true
	}
	for i, u := range v.Undecided {
		if u.Name == "" || u.Question == "" || len(u.ObservedGo) == 0 || u.Request.Method == "" || !routeIDs[u.Route] {
			t.Errorf("undecided[%d] %q is incomplete or names a route the fixture does not have (%q)", i, u.Name, u.Route)
		}
	}

	f := newEvFixture(t)
	seen := map[string]bool{}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			if c.Name == "" || seen[c.Name] {
				t.Fatalf("a case needs a unique name (%q)", c.Name)
			}
			seen[c.Name] = true
			if !routeIDs[c.Route] {
				t.Fatalf("the case names route %q, which the fixture does not have", c.Route)
			}
			if err := checkExpectShape(c.Expect); err != nil {
				t.Fatal(err)
			}
			f.reset()
			status, header, body := evSend(f.d, c.Request)
			ex := c.Expect
			if status != ex.Status {
				t.Errorf("status %d, want %d (body %s)", status, ex.Status, body)
			}
			// every answer: nosniff (http contract section 4); an envelope is application/json (section 5)
			if got := header.Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("X-Content-Type-Options %q, want nosniff", got)
			}
			if ran := f.ran(c.Route); ran != *ex.Handled {
				t.Errorf("handler of %q ran: %v, want %v", c.Route, ran, *ex.Handled)
			}
			for name, want := range ex.Headers {
				got := header.Get(name)
				switch http.CanonicalHeaderKey(name) {
				case "Content-Type":
					got, want = mediaType(got), mediaType(want)
				case "Allow":
					got, want = tokens(got), tokens(want)
				}
				if got != want {
					t.Errorf("header %s %q, want %q", name, got, want)
				}
			}
			for _, bad := range ex.MustNotContain {
				if strings.Contains(body, bad) {
					t.Errorf("the body contains %q: %s", bad, body)
				}
			}
			switch {
			case ex.Empty:
				if body != "" {
					t.Errorf("want an empty body, got %s", body)
				}
			case ex.JSON != nil:
				var want, got any
				if err := json.Unmarshal([]byte(*ex.JSON), &want); err != nil {
					t.Fatalf("bad expected json: %v", err)
				}
				if err := json.Unmarshal([]byte(body), &got); err != nil {
					t.Fatalf("the body is not JSON: %q", body)
				}
				if !reflect.DeepEqual(want, got) {
					t.Errorf("body %s, want %s", body, string(*ex.JSON))
				}
			case ex.Body != nil:
				if mediaType(header.Get("Content-Type")) != "application/json" {
					t.Errorf("an error answer is application/json, got %q", header.Get("Content-Type"))
				}
				compareEnvelope(t, *ex.Body, body)
			}
		})
	}
}

func evSend(d http.Handler, rq errorsRequest) (int, http.Header, string) {
	var hs []string
	for _, h := range rq.Headers {
		hs = append(hs, h[0], h[1])
	}
	r := request(rq.Method, rq.Path, rq.Body, hs...)
	rec := httptest.NewRecorder()
	d.ServeHTTP(rec, r)
	b, _ := io.ReadAll(rec.Result().Body)
	return rec.Code, rec.Result().Header, string(b)
}

func mediaType(s string) string {
	mt, _, _ := strings.Cut(s, ";")
	return strings.ToLower(strings.TrimSpace(mt))
}

// tokens normalises a comma-separated header (Allow): the trimmed members in the order sent.
func tokens(s string) string {
	parts := strings.Split(s, ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return strings.Join(parts, ",")
}

func checkExpectShape(ex errorsExpect) error {
	n := 0
	if ex.Body != nil {
		n++
	}
	if ex.JSON != nil {
		n++
	}
	if ex.Empty {
		n++
	}
	if n != 1 {
		return errors.New("an expect has exactly one of body, json and empty")
	}
	if ex.Status < 100 || ex.Status > 599 {
		return errors.New("an expect has a status")
	}
	if ex.Handled == nil {
		return errors.New("an expect says whether the handler ran (handled)")
	}
	if b := ex.Body; b != nil {
		if b.Error == "" {
			return errors.New("an envelope expectation names its error code")
		}
		k := 0
		if b.Details != nil {
			k++
		}
		if b.DetailCodes != nil {
			k++
		}
		if b.DetailKeys != nil {
			k++
		}
		if b.SingleDetailCode != "" {
			k++
		}
		if k > 1 {
			return errors.New("an envelope expectation has at most one of details, detailCodes, detailKeys and singleDetailCode")
		}
	}
	return nil
}

func compareEnvelope(t *testing.T, want errorsEnvelope, body string) {
	t.Helper()
	var got map[string]any
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("the body is not a JSON object: %q", body)
	}
	for k := range got {
		if k != "error" && k != "message" && k != "details" {
			t.Errorf("the envelope has an extra member %q: %s", k, body)
		}
	}
	if got["error"] != want.Error {
		t.Errorf("error %v, want %q", got["error"], want.Error)
	}
	msg, isStr := got["message"].(string)
	if !isStr || msg == "" {
		t.Errorf("the envelope has no message: %s", body)
	}
	if want.Message != nil && msg != *want.Message {
		t.Errorf("message %q, want %q", msg, *want.Message)
	}
	raw, has := got["details"]
	details := map[string]string{}
	if has {
		obj, ok := raw.(map[string]any)
		if !ok || len(obj) == 0 {
			t.Fatalf("details is present but is not a non-empty object: %v", raw)
		}
		for k, v := range obj {
			s, ok := v.(string)
			if !ok {
				t.Fatalf("details[%q] is not a string: %v", k, v)
			}
			details[k] = s
		}
	}
	switch {
	case want.Details != nil:
		if !maps.Equal(want.Details, details) {
			t.Errorf("details %v, want %v", details, want.Details)
		}
	case want.DetailCodes != nil:
		gotCodes := map[string]string{}
		for k, v := range details {
			gotCodes[k], _, _ = strings.Cut(v, ": ")
			if !errorCodeShape.MatchString(v) {
				t.Errorf("details[%q] = %q is not '<CODE>: <message>'", k, v)
			}
		}
		if !maps.Equal(want.DetailCodes, gotCodes) {
			t.Errorf("detail codes %v, want %v (details %v)", gotCodes, want.DetailCodes, details)
		}
	case want.DetailKeys != nil:
		keys := slices.Sorted(maps.Keys(details))
		if !slices.Equal(keys, slices.Sorted(slices.Values(want.DetailKeys))) {
			t.Errorf("detail keys %v, want %v", keys, want.DetailKeys)
		}
		for k, v := range details {
			if !errorCodeShape.MatchString(v) {
				t.Errorf("details[%q] = %q is not '<CODE>: <message>'", k, v)
			}
		}
	case want.SingleDetailCode != "":
		if len(details) != 1 {
			t.Errorf("want one detail, got %v", details)
		}
		for _, v := range details {
			if c, _, _ := strings.Cut(v, ": "); c != want.SingleDetailCode || !errorCodeShape.MatchString(v) {
				t.Errorf("detail %q, want code %s", v, want.SingleDetailCode)
			}
		}
	default:
		if has {
			t.Errorf("the envelope has details %v, want none", details)
		}
	}
}
