package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/mcp"
	"seroni.logres.io/go/trace"
)

// ---- a small application: things -----------------------------------------------------------------

type thing struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Tags []tag  `json:"tags"`
}

type tag struct {
	Label string `json:"label"`
}

type page struct {
	Items []thing `json:"items"`
}

type createBody struct {
	Name string `json:"name"`
	Tags []tag  `json:"tags"`
}

type blob struct {
	Text string `json:"text"`
}

type thingStatus string

func (thingStatus) EnumValues() []string { return []string{"OPEN", "CLOSED"} }

var (
	readThings   = fw.MustPermission("things:thing:read")
	manageThings = fw.MustPermission("things:thing:manage")
	door         = fw.MustPermission("things:admin:mcp:call")

	thingID   = httpfw.Path[string]("thingId")
	status    = httpfw.Query[thingStatus]("status").Optional()
	limit     = httpfw.Query[int32]("limit").Default(50)
	labels    = httpfw.Query[string]("label").List()
	createRul = validate.Of(validate.Field("name", func(b createBody) string { return b.Name }, validate.NotBlank(), validate.MaxLength(50)))

	listOp = httpfw.Get[page]("/api/things").ID("listThings").Summary("List things").
		Query(status, limit, labels).Permission(readThings).Build()
	getOp = httpfw.Get[thing]("/api/things/{thingId}").ID("getThing").Summary("Read a thing").
		Path(thingID).Permission(readThings).Error(404, "THING_NOT_FOUND", "there is no such thing").Build()
	createOp = httpfw.Post[createBody, thing]("/api/things", createRul).ID("createThing").Summary("Create a thing").
			Status(http.StatusCreated).Permission(manageThings).Build()
	deleteOp = httpfw.Delete[httpfw.NoBody]("/api/things/{thingId}").ID("deleteThing").Summary("Delete a thing").
			Path(thingID).Permission(manageThings).Build()
	bigOp = httpfw.Get[blob]("/api/big").ID("bigThing").Summary("A large answer").Permission(readThings).Build()
	// operations that break a tool rule
	publicOp    = httpfw.Get[blob]("/api/public").ID("publicThing").Build()
	operatorsOp = httpfw.Get[blob]("/api/operators").ID("operatorsThing").Permission(readThings).OperatorsOnly().Build()
)

func goodTools() []mcp.Tool {
	return []mcp.Tool{
		mcp.ToolFor(listOp, "list_things", "List the client's things, optionally by status and label."),
		mcp.ToolFor(getOp, "get_thing", "Read one thing by its id."),
		mcp.ToolFor(createOp, "create_thing", "Create a thing with a name.").Writes(),
		mcp.ToolFor(deleteOp, "delete_thing", "Delete a thing. This cannot be undone.").Destructive().Idempotent(),
		mcp.ToolFor(bigOp, "big_thing", "Return a large answer."),
	}
}

// seen is what a handler saw of the request it was given.
type seen struct {
	principal   string
	correlation string
	query       string
	auth        string
}

type things struct {
	mu   sync.Mutex
	last seen
	big  int
}

func (th *things) note(cx fw.Context, r *http.Request) {
	th.mu.Lock()
	defer th.mu.Unlock()
	p, _ := cx.Principal()
	th.last = seen{principal: p.String(), correlation: cx.Correlation().String(), query: r.URL.RawQuery, auth: r.Header.Get("Authorization")}
}

func (th *things) saw() seen {
	th.mu.Lock()
	defer th.mu.Unlock()
	return th.last
}

func (th *things) bind(rt *httpfw.Routes, opts ...httpfw.RouteOption) {
	rt.Bind(httpfw.Handle(listOp, func(_ context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (page, error) {
		th.note(cx, in.Request)
		out := page{Items: []thing{}}
		for i := range limit.Value(in.Params) {
			if i >= 2 {
				break
			}
			out.Items = append(out.Items, thing{ID: fmt.Sprintf("th_%d", i+1), Name: strings.Join(labels.Value(in.Params), "+"), Tags: []tag{}})
		}
		return out, nil
	}, opts...))
	rt.Bind(httpfw.Handle(getOp, func(_ context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (thing, error) {
		th.note(cx, in.Request)
		switch id := thingID.Value(in.Params); id {
		case "missing":
			return thing{}, httpfw.NotFound("there is no such thing")
		case "broken":
			return thing{}, errors.New("the database said no: secret detail")
		default:
			return thing{ID: id, Name: "A thing", Tags: []tag{{Label: "blue"}}}, nil
		}
	}))
	rt.Bind(httpfw.Handle(createOp, func(_ context.Context, cx fw.Context, in httpfw.In[createBody]) (thing, error) {
		th.note(cx, in.Request)
		tags := in.Body.Tags
		if tags == nil {
			tags = []tag{}
		}
		return thing{ID: "th_new", Name: in.Body.Name, Tags: tags}, nil
	}))
	rt.Bind(httpfw.Handle(deleteOp, func(_ context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		th.note(cx, in.Request)
		return httpfw.NoBody{}, nil
	}))
	rt.Bind(httpfw.Handle(bigOp, func(_ context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (blob, error) {
		th.note(cx, in.Request)
		return blob{Text: strings.Repeat("x", th.big)}, nil
	}))
}

// ---- the caller -----------------------------------------------------------------------------------

// tokens is a context resolver for tests: a bearer token names a set of permissions.
type tokens map[string][]fw.Permission

func (ts tokens) Resolve(r *http.Request) (fw.Context, error) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	perms, known := ts[token]
	if !ok || !known {
		return fw.Context{}, httpfw.Unauthenticated("authentication is required")
	}
	cx, err := fw.NewContext(fw.MustClientID("acme"), fw.NewCorrelationID())
	if err != nil {
		return fw.Context{}, err
	}
	return cx.WithPrincipalOfKind(fw.MustPrincipalID("agent-"+token), fw.PrincipalService).WithPermissions(perms...), nil
}

// ResolveResource implements httpfw.ResourceResolver: a token of the map stands for one issued for
// the endpoint, except "platform", which stands for one issued for the platform and is accepted only
// while the transition setting is on. The audience rule itself is the auth module's (its tests).
func (ts tokens) ResolveResource(r *http.Request, a httpfw.ResourceAudience) (fw.Context, error) {
	audiences.record(a)
	if strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ") == "platform" && a.IssuerAllowedBy == "" {
		return fw.Context{}, httpfw.Unauthenticated("authentication is required")
	}
	return ts.Resolve(r)
}

// audiences records the audiences the endpoint asked the resolver for, by resource.
var audiences = &askedAudiences{seen: map[string]httpfw.ResourceAudience{}}

type askedAudiences struct {
	mu   sync.Mutex
	seen map[string]httpfw.ResourceAudience
}

func (a *askedAudiences) record(x httpfw.ResourceAudience) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.seen[x.Resource] = x
}

func (a *askedAudiences) of(resource string) (httpfw.ResourceAudience, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	x, ok := a.seen[resource]
	return x, ok
}

var callers = tokens{
	"platform": {door, readThings},
	"all":      {door, readThings, manageThings},
	"reader":   {door, readThings},
	"nodoor":   {readThings, manageThings},
}

// ---- the application ------------------------------------------------------------------------------

type rig struct {
	t        *testing.T
	base     string
	things   *things
	logs     *syncBuffer
	spans    *spanSink
	boot     *fw.Boot
	declared *mcp.Declared
	stop     func() // shuts the application down, once: what is left in the export queue is sent
}

type rigOptions struct {
	env   map[string]string
	tools []mcp.Tool
	limit httpfw.Middleware
	noLim bool
	// listOpts are route options of the list operation's own route (a limit of its own)
	listOpts []httpfw.RouteOption
	big      int
	// odd declares and binds the two operations that cannot be tools
	odd bool
}

func pass(next httpfw.HandlerFunc) httpfw.HandlerFunc { return next }

func newApp(t *testing.T, o rigOptions, out io.Writer) (*fw.App, fw.BuildFunc, *rig) {
	t.Helper()
	env := map[string]string{
		"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0", "MCP_ENABLED": "true",
		"MCP_PUBLIC_URL": "https://things.example.com/mcp", "MCP_AUTHORIZATION_SERVER": "https://platform.example.com",
		"TRACING_SAMPLE_RATIO": "1",
	}
	maps.Copy(env, o.env)
	r := &rig{t: t, things: &things{big: o.big}, logs: &syncBuffer{}, spans: &spanSink{}}
	logger := slog.New(slog.NewJSONHandler(r.logs, &slog.HandlerOptions{Level: slog.LevelInfo}))
	app := fw.New("things", fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithOutput(out, io.Discard),
		fw.WithLogger(logger), fw.WithTraceExporter(r.spans))
	web := httpfw.Declare(app)
	web.Operations(listOp, getOp, createOp, deleteOp, bigOp)
	if o.odd {
		web.Operations(publicOp, operatorsOp)
	}
	agents := mcp.Declare(app, web)
	r.declared = agents
	tools := o.tools
	if tools == nil {
		tools = goodTools()
	}
	agents.Tools(tools...)
	agents.Instructions("Things is a list of things.")
	agents.Version("1.2.3")
	build := func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		r.boot = b
		rt := httpfw.NewRoutes("things")
		r.things.bind(rt, o.listOpts...)
		if o.odd {
			nothing := func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (blob, error) { return blob{}, nil }
			rt.Bind(httpfw.Handle(publicOp, nothing))
			rt.Bind(httpfw.Handle(operatorsOp, nothing))
		}
		opts := mcp.Options{Limit: o.limit}
		if opts.Limit == nil && !o.noLim {
			opts.Limit = pass
		}
		routes, err := agents.Build(b, opts)
		if err != nil {
			return nil, err
		}
		srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{rt, routes}, httpfw.WithResolver(callers))
		if err != nil {
			return nil, err
		}
		b.OnStarted("port", func(context.Context) error {
			r.base = fmt.Sprintf("http://127.0.0.1:%d", srv.Port())
			return nil
		})
		return srv, nil
	}
	return app, build, r
}

func start(t *testing.T, o rigOptions) (*rig, error) {
	t.Helper()
	app, build, r := newApp(t, o, io.Discard)
	run, err := app.Start(t.Context(), build)
	if err != nil {
		return nil, err
	}
	r.stop = sync.OnceFunc(func() { _ = run.Shutdown() })
	t.Cleanup(r.stop)
	return r, nil
}

func mustStart(t *testing.T, o rigOptions) *rig {
	t.Helper()
	r, err := start(t, o)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// answer is an HTTP answer of the endpoint.
type answer struct {
	status int
	header http.Header
	body   string
	json   map[string]any
}

// result returns the JSON-RPC result, failing the test when there is none.
func (a answer) result(t *testing.T) map[string]any {
	t.Helper()
	res, ok := a.json["result"].(map[string]any)
	if !ok {
		t.Fatalf("no result: %d %s", a.status, a.body)
	}
	return res
}

// rpcError returns the JSON-RPC error's code and message.
func (a answer) rpcError(t *testing.T) (int, string) {
	t.Helper()
	e, ok := a.json["error"].(map[string]any)
	if !ok {
		t.Fatalf("no error: %d %s", a.status, a.body)
	}
	code, _ := e["code"].(float64)
	msg, _ := e["message"].(string)
	return int(code), msg
}

func (r *rig) send(method, path, token, body string, headers ...string) answer {
	r.t.Helper()
	req, err := http.NewRequestWithContext(r.t.Context(), method, r.base+path, strings.NewReader(body))
	if err != nil {
		r.t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	a := answer{status: res.StatusCode, header: res.Header, body: string(b)}
	_ = json.Unmarshal(b, &a.json)
	return a
}

// old sends a request by the rules of the older revisions.
func (r *rig) old(token, method, params string) answer {
	r.t.Helper()
	body := `{"jsonrpc":"2.0","id":1,"method":"` + method + `"`
	if params != "" {
		body += `,"params":` + params
	}
	return r.send("POST", "/mcp", token, body+"}")
}

// modern sends a request by the 2026-07-28 rules; params is the JSON object's members without the
// braces, to which _meta is added.
func (r *rig) modern(token, method, name, params string) answer {
	r.t.Helper()
	meta := `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}`
	if params != "" {
		meta = params + "," + meta
	}
	headers := []string{"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", method}
	if name != "" {
		headers = append(headers, "Mcp-Name", name)
	}
	return r.send("POST", "/mcp", token, `{"jsonrpc":"2.0","id":"a","method":"`+method+`","params":{`+meta+`}}`, headers...)
}

// call calls a tool by the older rules and returns the tool result.
func (r *rig) call(token, tool, arguments string) map[string]any {
	r.t.Helper()
	return r.old(token, "tools/call", `{"name":"`+tool+`","arguments":`+arguments+`}`).result(r.t)
}

// text returns the text of a tool result's content block.
func text(t *testing.T, result map[string]any, i int) string {
	t.Helper()
	content, _ := result["content"].([]any)
	if i >= len(content) {
		t.Fatalf("no content block %d in %v", i, result)
	}
	block, _ := content[i].(map[string]any)
	s, _ := block["text"].(string)
	return s
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// lines returns the log lines whose message is msg.
func (b *syncBuffer) lines(msg string) []map[string]any {
	var out []map[string]any
	for line := range strings.SplitSeq(b.String(), "\n") {
		var m map[string]any
		if json.Unmarshal([]byte(line), &m) == nil && m["msg"] == msg {
			out = append(out, m)
		}
	}
	return out
}

type spanSink struct {
	mu    sync.Mutex
	spans []trace.SpanData
}

func (s *spanSink) Export(_ context.Context, spans []trace.SpanData) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.spans = append(s.spans, spans...)
	return nil
}

func (*spanSink) Shutdown(context.Context) error { return nil }

func (s *spanSink) all() []trace.SpanData {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]trace.SpanData(nil), s.spans...)
}
