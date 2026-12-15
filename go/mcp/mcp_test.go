package mcp_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/mcp"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/ratelimit"
	"seroni.logres.io/go/trace"
)

// ---- listing ---------------------------------------------------------------------------------------

func toolNames(t *testing.T, result map[string]any) []string {
	t.Helper()
	tools, ok := result["tools"].([]any)
	if !ok {
		t.Fatalf("no tools in %v", result)
	}
	var names []string
	for _, tool := range tools {
		m, _ := tool.(map[string]any)
		n, _ := m["name"].(string)
		names = append(names, n)
	}
	return names
}

func TestToolsAreListedInOrderForTheCallersPermissions(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	all := toolNames(t, r.old("all", "tools/list", "").result(t))
	if strings.Join(all, " ") != "list_things get_thing create_thing delete_thing big_thing" {
		t.Errorf("a caller with every permission sees %v", all)
	}
	reader := toolNames(t, r.old("reader", "tools/list", "").result(t))
	if strings.Join(reader, " ") != "list_things get_thing big_thing" {
		t.Errorf("a caller who may only read sees %v", reader)
	}
	if a := r.old("all", "tools/list", `{"cursor":""}`); a.status != 200 {
		t.Errorf("a cursor: %d", a.status)
	} else if code, msg := a.rpcError(t); code != -32602 || msg != "Invalid cursor" {
		t.Errorf("a cursor: %d %s", code, msg)
	}
}

func TestAToolIsDescribedFromTheOperation(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	a := r.old("all", "tools/list", "")
	var listed struct {
		Result struct {
			Tools []json.RawMessage `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(a.body), &listed); err != nil || len(listed.Result.Tools) != 5 {
		t.Fatalf("%v %s", err, a.body)
	}
	const wantList = `{"name":"list_things","title":"List things","description":"List the client's things, optionally by status and label.",` +
		`"inputSchema":{"type":"object","properties":{` +
		`"status":{"type":"string","enum":["OPEN","CLOSED"]},` +
		`"limit":{"type":"integer","format":"int32","default":50},` +
		`"label":{"type":"array","items":{"type":"string"}}},` +
		`"additionalProperties":false},` +
		`"outputSchema":{"type":"object","properties":{"items":{"type":"array","items":{"$ref":"#/$defs/thing"}}},"required":["items"],"additionalProperties":false,` +
		`"$defs":{"tag":{"type":"object","properties":{"label":{"type":"string"}},"required":["label"],"additionalProperties":false},` +
		`"thing":{"type":"object","properties":{"id":{"type":"string"},"name":{"type":"string"},"tags":{"type":"array","items":{"$ref":"#/$defs/tag"}}},"required":["id","name","tags"],"additionalProperties":false}}},` +
		`"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}}`
	if got := string(listed.Result.Tools[0]); got != wantList {
		t.Errorf("list_things:\n got %s\nwant %s", got, wantList)
	}
	const wantCreate = `{"name":"create_thing","title":"Create a thing","description":"Create a thing with a name.",` +
		`"inputSchema":{"type":"object","properties":{"body":{"$ref":"#/$defs/createBody"}},"required":["body"],"additionalProperties":false,` +
		`"$defs":{"createBody":{"type":"object","properties":{"name":{"type":"string","pattern":"\\S","minLength":1,"maxLength":50},"tags":{"type":"array","items":{"$ref":"#/$defs/tag"}}},"required":["name","tags"],"additionalProperties":false},` +
		`"tag":{"type":"object","properties":{"label":{"type":"string"}},"required":["label"],"additionalProperties":false}}},`
	if got := string(listed.Result.Tools[2]); !strings.HasPrefix(got, wantCreate) {
		t.Errorf("create_thing:\n got %s\nwant %s...", got, wantCreate)
	}
	if got := string(listed.Result.Tools[2]); !strings.HasSuffix(got, `"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}}`) {
		t.Errorf("create_thing's hints: %s", got)
	}
	del := string(listed.Result.Tools[3])
	if !strings.Contains(del, `"inputSchema":{"type":"object","properties":{"thingId":{"type":"string"}},"required":["thingId"],"additionalProperties":false}`) ||
		strings.Contains(del, "outputSchema") ||
		!strings.HasSuffix(del, `"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true,"openWorldHint":false}}`) {
		t.Errorf("delete_thing: %s", del)
	}
}

func TestTheToolsCommandPrintsWhatACallerWithEveryPermissionIsListed(t *testing.T) {
	t.Parallel()
	var out bytes.Buffer
	app, build, _ := newApp(t, rigOptions{env: map[string]string{"MCP_ENABLED": "false"}}, &out)
	if code := app.Launch(t.Context(), []string{"mcp-tools"}, build); code != 0 {
		t.Fatalf("exit %d: %s", code, out.String())
	}
	var printed struct {
		Tools []json.RawMessage `json:"tools"`
	}
	if err := json.Unmarshal(out.Bytes(), &printed); err != nil || len(printed.Tools) != 5 {
		t.Fatalf("%v: %s", err, out.String())
	}
	r := mustStart(t, rigOptions{})
	var listed struct {
		Result struct {
			Tools []json.RawMessage `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(r.old("all", "tools/list", "").body), &listed); err != nil {
		t.Fatal(err)
	}
	for i := range printed.Tools {
		var a, b bytes.Buffer
		if json.Compact(&a, printed.Tools[i]) != nil || json.Compact(&b, listed.Result.Tools[i]) != nil || a.String() != b.String() {
			t.Errorf("tool %d differs:\n%s\n%s", i, a.String(), b.String())
		}
	}
}

// ---- calling ---------------------------------------------------------------------------------------

func TestAToolCallRunsTheOperationAsTheCaller(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	a := r.send("POST", "/mcp", "reader", `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_thing","arguments":{"thingId":"th 1/x"}}}`,
		"X-Correlation-Id", "corr-42")
	res := a.result(t)
	const want = `{"id":"th 1/x","name":"A thing","tags":[{"label":"blue"}]}`
	if got := text(t, res, 0); got != want {
		t.Errorf("the text: %s", got)
	}
	structured, _ := json.Marshal(res["structuredContent"])
	if string(structured) != want {
		t.Errorf("the structured content: %s", structured)
	}
	if _, isError := res["isError"]; isError {
		t.Errorf("a success says isError: %v", res)
	}
	if id, _ := a.json["id"].(float64); id != 7 {
		t.Errorf("the id: %v", a.json["id"])
	}
	saw := r.things.saw()
	if saw.principal != "agent-reader" || saw.correlation != "corr-42" || saw.auth != "Bearer reader" {
		t.Errorf("the handler saw %+v", saw)
	}
}

func TestQueryArgumentsBecomeTheQuery(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	res := r.call("reader", "list_things", `{"limit":1,"label":["a b","c&d"],"status":"OPEN"}`)
	if got := text(t, res, 0); got != `{"items":[{"id":"th_1","name":"a b+c&d","tags":[]}]}` {
		t.Errorf("the result: %s", got)
	}
	if q := r.things.saw().query; q != "label=a+b&label=c%26d&limit=1&status=OPEN" {
		t.Errorf("the query: %s", q)
	}
	// the default applies when the argument is absent, and no arguments at all is an empty object
	res = r.old("reader", "tools/call", `{"name":"list_things"}`).result(t)
	if got := text(t, res, 0); !strings.Contains(got, `"th_2"`) {
		t.Errorf("without arguments: %s", got)
	}
}

func TestAWritingToolSendsItsBody(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	res := r.call("all", "create_thing", `{"body":{"name":"Lamp","tags":[{"label":"new"}]}}`)
	if got := text(t, res, 0); got != `{"id":"th_new","name":"Lamp","tags":[{"label":"new"}]}` {
		t.Errorf("the result: %s", got)
	}
	res = r.call("all", "delete_thing", `{"thingId":"th_1"}`)
	if got := text(t, res, 0); got != "Done. The operation returned no content." || res["structuredContent"] != nil {
		t.Errorf("a 204: %v", res)
	}
}

// ---- failures --------------------------------------------------------------------------------------

func TestTheOperationsRefusalIsAToolErrorWithItsEnvelope(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	cases := []struct{ tool, args, want string }{
		{"get_thing", `{"thingId":"missing"}`, `{"error":"NOT_FOUND","message":"there is no such thing"}`},
		{"create_thing", `{"body":{"name":" ","tags":[]}}`, `{"error":"VALIDATION","message":"request is invalid","details":{"name":"NOT_BLANK: must not be blank"}}`},
		{"create_thing", `{"body":{"name":"x","tags":[],"colour":"red"}}`, `{"error":"VALIDATION","message":"request is invalid","details":{"colour":"INVALID_JSON: unknown property"}}`},
		{"list_things", `{"limit":"many"}`, `{"error":"VALIDATION","message":"request is invalid","details":{"limit":"INVALID: must be an integer"}}`},
		{"list_things", `{"status":"LOST"}`, `{"error":"VALIDATION","message":"request is invalid","details":{"status":"INVALID: must be one of: OPEN, CLOSED"}}`},
		// what the adapter refuses itself, in the same form
		{"create_thing", `{}`, `{"error":"VALIDATION","message":"request is invalid","details":{"body":"REQUIRED: is required"}}`},
		{"get_thing", `{}`, `{"error":"VALIDATION","message":"request is invalid","details":{"thingId":"REQUIRED: is required"}}`},
		{"get_thing", `{"thingId":{"a":1}}`, `{"error":"VALIDATION","message":"request is invalid","details":{"thingId":"INVALID: must be a string, a number or a boolean"}}`},
		{"get_thing", `{"thingId":"x","extra":1,"body":{}}`, `{"error":"VALIDATION","message":"request is invalid","details":{"body":"UNKNOWN: the tool takes no such argument","extra":"UNKNOWN: the tool takes no such argument"}}`},
		{"list_things", `{"label":[["a"]]}`, `{"error":"VALIDATION","message":"request is invalid","details":{"label":"INVALID: must be a list of strings, numbers or booleans"}}`},
	}
	for _, c := range cases {
		res := r.call("all", c.tool, c.args)
		if res["isError"] != true || text(t, res, 0) != c.want || res["structuredContent"] != nil {
			t.Errorf("%s %s:\n got %v\nwant %s", c.tool, c.args, res, c.want)
		}
	}
}

func TestAnInternalFailureSaysNothingOfItsCauseAndIsLoggedOnce(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	res := r.call("reader", "get_thing", `{"thingId":"broken"}`)
	if res["isError"] != true || text(t, res, 0) != `{"error":"INTERNAL","message":"internal error"}` {
		t.Errorf("the result: %v", res)
	}
	if n := strings.Count(r.logs.String(), "secret detail"); n != 1 {
		t.Errorf("the cause is logged %d times, want once:\n%s", n, r.logs.String())
	}
	lines := r.logs.lines("tool call")
	if len(lines) != 1 || lines[0]["tool"] != "get_thing" || lines[0]["operation"] != "getThing" ||
		lines[0]["status"] != float64(500) || lines[0]["error_code"] != "INTERNAL" {
		t.Errorf("the tool call line: %v", lines)
	}
	if strings.Contains(r.logs.String(), "broken") {
		t.Errorf("an argument is in the log:\n%s", r.logs.String())
	}
}

func TestAResultOverTheLimitIsNotReturned(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{big: 5000, env: map[string]string{"MCP_MAX_RESULT_BYTES": "2048"}})
	res := r.call("reader", "big_thing", `{}`)
	if res["isError"] != true || !strings.HasPrefix(text(t, res, 0), `{"error":"RESULT_TOO_LARGE","message":"the result is larger than 2048 bytes and was not returned`) {
		t.Errorf("the result: %v", res)
	}
}

func TestTheOperationsOwnLimitAppliesAndSaysWhenToRetry(t *testing.T) {
	t.Parallel()
	limiter, err := ratelimit.NewMemory("list", ratelimit.MustPolicy(1, time.Hour, 1))
	if err != nil {
		t.Fatal(err)
	}
	own, err := ratelimit.Middleware(limiter, ratelimit.Principal())
	if err != nil {
		t.Fatal(err)
	}
	r := mustStart(t, rigOptions{listOpts: []httpfw.RouteOption{httpfw.With(own)}})
	if res := r.call("reader", "list_things", `{}`); res["isError"] == true {
		t.Fatalf("the first call: %v", res)
	}
	res := r.call("reader", "list_things", `{}`)
	if res["isError"] != true || text(t, res, 0) != `{"error":"RATE_LIMITED","message":"too many requests"}` ||
		!strings.HasPrefix(text(t, res, 1), "Retry after ") {
		t.Errorf("the second call: %v", res)
	}
}

// ---- signing in ------------------------------------------------------------------------------------

const challenge = `resource_metadata="https://things.example.com/.well-known/oauth-protected-resource/mcp"`

func TestOnlyABearerTokenOpensTheEndpoint(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	const list = `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
	for name, a := range map[string]answer{
		"no credentials": r.send("POST", "/mcp", "", list),
		"a cookie":       r.send("POST", "/mcp", "", list, "Cookie", "session=abc"),
		"basic":          r.send("POST", "/mcp", "", list, "Authorization", "Basic YTpi"),
		"a bad token":    r.send("POST", "/mcp", "stolen", list),
	} {
		if a.status != 401 || a.header.Get("WWW-Authenticate") != "Bearer "+challenge || !strings.Contains(a.body, "UNAUTHENTICATED") {
			t.Errorf("%s: %d %q %s", name, a.status, a.header.Get("WWW-Authenticate"), a.body)
		}
	}
}

func TestPermissionsAreTheScopes(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	a := r.old("nodoor", "tools/list", "")
	if a.status != 403 || a.header.Get("WWW-Authenticate") != `Bearer error="insufficient_scope", scope="things:admin:mcp:call", `+challenge {
		t.Errorf("without the endpoint's permission: %d %q", a.status, a.header.Get("WWW-Authenticate"))
	}
	a = r.old("reader", "tools/call", `{"name":"create_thing","arguments":{"body":{"name":"x","tags":[]}}}`)
	if a.status != 403 || a.header.Get("WWW-Authenticate") != `Bearer error="insufficient_scope", scope="things:thing:manage", `+challenge {
		t.Errorf("a tool the caller may not call: %d %q %s", a.status, a.header.Get("WWW-Authenticate"), a.body)
	}
	if saw := r.things.saw(); saw.principal != "" {
		t.Errorf("the operation ran: %+v", saw)
	}
}

func TestTheProtectedResourceMetadata(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	const want = `{"resource":"https://things.example.com/mcp","authorization_servers":["https://platform.example.com"],` +
		`"scopes_supported":["things:admin:mcp:call","things:thing:read","things:thing:manage"],"bearer_methods_supported":["header"],"resource_name":"things"}`
	for _, path := range []string{"/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"} {
		if a := r.send("GET", path, "", ""); a.status != 200 || a.body != want {
			t.Errorf("%s: %d %s", path, a.status, a.body)
		}
	}
}

func TestARequestWithAnOriginIsRefusedUnlessItIsAllowed(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{env: map[string]string{"MCP_ALLOWED_ORIGINS": "https://agent.example.com"}})
	if a := r.send("POST", "/mcp", "all", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, "Origin", "https://evil.example.com"); a.status != 403 || !strings.Contains(a.body, "ORIGIN_NOT_ALLOWED") {
		t.Errorf("another origin: %d %s", a.status, a.body)
	}
	if a := r.send("POST", "/mcp", "all", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, "Origin", "https://agent.example.com"); a.status != 200 {
		t.Errorf("the allowed origin: %d %s", a.status, a.body)
	}
	// the guard acts on the endpoint only
	if a := r.send("GET", "/api/things", "reader", "", "Origin", "https://evil.example.com"); a.status != 200 {
		t.Errorf("another route: %d %s", a.status, a.body)
	}
}

func TestTheEndpointsLimitRefusesWith429(t *testing.T) {
	t.Parallel()
	limiter, err := ratelimit.NewMemory("mcp", ratelimit.MustPolicy(2, time.Hour, 2))
	if err != nil {
		t.Fatal(err)
	}
	limit, err := ratelimit.Middleware(limiter, ratelimit.Principal())
	if err != nil {
		t.Fatal(err)
	}
	r := mustStart(t, rigOptions{limit: limit})
	for range 2 {
		if a := r.old("reader", "ping", ""); a.status != 200 {
			t.Fatalf("within the limit: %d", a.status)
		}
	}
	if a := r.old("reader", "ping", ""); a.status != 429 || a.header.Get("Retry-After") == "" || !strings.Contains(a.body, "RATE_LIMITED") {
		t.Errorf("over the limit: %d %s", a.status, a.body)
	}
	if a := r.old("all", "ping", ""); a.status != 200 {
		t.Errorf("another principal has its own budget: %d", a.status)
	}
}

// ---- the protocol ----------------------------------------------------------------------------------

func TestTheOlderRevisionsOpenWithInitialize(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	a := r.old("reader", "initialize", `{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}`)
	const want = `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"things","version":"1.2.3"},"instructions":"Things is a list of things."}}`
	if a.status != 200 || a.body != want || a.header.Get("Mcp-Session-Id") != "" || a.header.Get("Content-Type") != "application/json" {
		t.Errorf("initialize: %d %s", a.status, a.body)
	}
	if got := r.old("reader", "initialize", `{"protocolVersion":"2024-11-05"}`).result(t)["protocolVersion"]; got != "2025-11-25" {
		t.Errorf("a revision the endpoint does not serve is answered with %v", got)
	}
	if a := r.send("POST", "/mcp", "reader", `{"jsonrpc":"2.0","method":"notifications/initialized"}`); a.status != 202 || a.body != "" {
		t.Errorf("a notification: %d %q", a.status, a.body)
	}
	if a := r.old("reader", "ping", ""); a.body != `{"jsonrpc":"2.0","id":1,"result":{}}` {
		t.Errorf("ping: %s", a.body)
	}
	if a := r.old("reader", "resources/list", ""); a.status != 200 {
		t.Errorf("an unknown method: %d", a.status)
	} else if code, _ := a.rpcError(t); code != -32601 {
		t.Errorf("an unknown method: %d", code)
	}
	if a := r.send("POST", "/mcp", "reader", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, "Mcp-Protocol-Version", "1999-01-01"); a.status != 400 {
		t.Errorf("an unknown revision in the header: %d", a.status)
	}
	if a := r.send("POST", "/mcp", "reader", `{"jsonrpc":"2.0","id":1,"result":{}}`); a.status != 202 {
		t.Errorf("a client's response: %d", a.status)
	}
	if res := r.old("reader", "tools/list", "").result(t); res["resultType"] != nil || res["_meta"] != nil || res["ttlMs"] != nil {
		t.Errorf("an older result carries the newer fields: %v", res)
	}
}

func TestTheStatelessRevision(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	a := r.modern("reader", "server/discover", "", "")
	const want = `{"jsonrpc":"2.0","id":"a","result":{"resultType":"complete","supportedVersions":["2026-07-28","2025-11-25","2025-06-18","2025-03-26"],` +
		`"capabilities":{"tools":{}},"instructions":"Things is a list of things.","ttlMs":300000,"cacheScope":"public",` +
		`"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"things","version":"1.2.3"}}}}`
	if a.status != 200 || a.body != want {
		t.Errorf("discover: %d\n got %s\nwant %s", a.status, a.body, want)
	}
	list := r.modern("reader", "tools/list", "", "").result(t)
	if list["resultType"] != "complete" || list["cacheScope"] != "private" || list["ttlMs"] != float64(300000) || len(toolNames(t, list)) != 3 {
		t.Errorf("tools/list: %v", list)
	}
	res := r.modern("reader", "tools/call", "get_thing", `"name":"get_thing","arguments":{"thingId":"th_9"}`).result(t)
	if res["resultType"] != "complete" || !strings.Contains(text(t, res, 0), `"th_9"`) {
		t.Errorf("tools/call: %v", res)
	}
	// the tool's name may be mirrored in the Base64 form
	res = r.send("POST", "/mcp", "reader",
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_thing","arguments":{"thingId":"th_9"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`,
		"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "tools/call", "Mcp-Name", "=?base64?Z2V0X3RoaW5n?=").result(t)
	if res["resultType"] != "complete" {
		t.Errorf("a Base64 name: %v", res)
	}
}

func TestTheStatelessRevisionsHeaderRules(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	const meta = `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}`
	body := func(method, params string) string {
		return `{"jsonrpc":"2.0","id":1,"method":"` + method + `","params":{` + params + `}}`
	}
	cases := []struct {
		name    string
		body    string
		headers []string
		status  int
		code    int
	}{
		{"no version header", body("tools/list", meta), []string{"Mcp-Method", "tools/list"}, 400, -32020},
		{"another version in the header", body("tools/list", meta), []string{"Mcp-Protocol-Version", "2025-11-25", "Mcp-Method", "tools/list"}, 400, -32020},
		{"no method header", body("tools/list", meta), []string{"Mcp-Protocol-Version", "2026-07-28"}, 400, -32020},
		{"another method in the header", body("tools/list", meta), []string{"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "tools/call"}, 400, -32020},
		{"another tool in the header", body("tools/call", `"name":"get_thing",`+meta), []string{"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "tools/call", "Mcp-Name", "delete_thing"}, 400, -32020},
		{
			"a version not served", body("tools/list", `"_meta":{"io.modelcontextprotocol/protocolVersion":"2030-01-01","io.modelcontextprotocol/clientCapabilities":{}}`),
			[]string{"Mcp-Protocol-Version", "2030-01-01", "Mcp-Method", "tools/list"},
			400, -32022,
		},
		{
			"no client capabilities", body("tools/list", `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}`),
			[]string{"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "tools/list"},
			400, -32602,
		},
		{"an unknown method", body("resources/list", meta), []string{"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "resources/list"}, 404, -32601},
		{"ping, which the revision removed", body("ping", meta), []string{"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "ping"}, 404, -32601},
	}
	for _, c := range cases {
		a := r.send("POST", "/mcp", "reader", c.body, c.headers...)
		if code, _ := a.rpcError(t); a.status != c.status || code != c.code {
			t.Errorf("%s: %d %d, want %d %d (%s)", c.name, a.status, code, c.status, c.code, a.body)
		}
	}
	a := r.send("POST", "/mcp", "reader", body("tools/list", `"_meta":{"io.modelcontextprotocol/protocolVersion":"2030-01-01","io.modelcontextprotocol/clientCapabilities":{}}`),
		"Mcp-Protocol-Version", "2030-01-01", "Mcp-Method", "tools/list")
	if !strings.Contains(a.body, `"data":{"supported":["2026-07-28","2025-11-25","2025-06-18","2025-03-26"],"requested":"2030-01-01"}`) {
		t.Errorf("the supported versions: %s", a.body)
	}
	if a := r.send("POST", "/mcp", "reader", `{"jsonrpc":"2.0","id":1,"result":{}}`, "Mcp-Protocol-Version", "2026-07-28"); a.status != 400 {
		t.Errorf("a client's response by the stateless rules: %d", a.status)
	}
}

func TestMalformedMessages(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	cases := []struct {
		name, body string
		status     int
		code       int
	}{
		{"not JSON", `{"jsonrpc":`, 400, -32700},
		{"a batch", `[{"jsonrpc":"2.0","id":1,"method":"ping"}]`, 400, -32600},
		{"not version 2.0", `{"jsonrpc":"1.0","id":1,"method":"ping"}`, 400, -32600},
		{"an object as id", `{"jsonrpc":"2.0","id":{},"method":"ping"}`, 400, -32600},
		{"neither a method nor a result", `{"jsonrpc":"2.0","id":1}`, 400, -32600},
		{"an unknown tool", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"drop_everything"}}`, 200, -32602},
		{"a call without a name", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}`, 200, -32602},
		{"arguments that are not an object", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_thing","arguments":[1]}}`, 200, -32602},
		{"params that are not an object", `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":[1]}`, 200, -32602},
	}
	for _, c := range cases {
		a := r.send("POST", "/mcp", "all", c.body)
		if code, _ := a.rpcError(t); a.status != c.status || code != c.code {
			t.Errorf("%s: %d %d, want %d %d (%s)", c.name, a.status, code, c.status, c.code, a.body)
		}
	}
	if a := r.send("POST", "/mcp", "all", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"drop_everything"}}`); !strings.Contains(a.body, "Unknown tool: drop_everything") {
		t.Errorf("an unknown tool: %s", a.body)
	}
	for _, method := range []string{"GET", "DELETE"} {
		if a := r.send(method, "/mcp", "all", ""); a.status != 405 || a.header.Get("Allow") == "" {
			t.Errorf("%s: %d", method, a.status)
		}
	}
}

// ---- tracing and metrics ---------------------------------------------------------------------------

func TestACallIsTracedBeneathItsRequestAndCounted(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{})
	r.call("reader", "get_thing", `{"thingId":"th_1"}`)
	r.call("reader", "get_thing", `{"thingId":"missing"}`)
	var text bytes.Buffer
	if err := metrics.WritePrometheus(&text, r.boot.Metrics().Snapshot()); err != nil {
		t.Fatal(err)
	}
	r.stop()
	var server, inner trace.SpanData
	for _, s := range r.spans.all() {
		if s.Name == "POST /mcp" && server.Name == "" {
			server = s
		}
	}
	for _, s := range r.spans.all() {
		if s.Name == "call GET /api/things/{thingId}" && s.TraceID == server.TraceID {
			inner = s
		}
	}
	if server.Kind != trace.Server || inner.Kind != trace.Internal || inner.Parent != server.SpanID {
		t.Fatalf("the spans: server %+v\ninner %+v", server, inner)
	}
	attr := func(s trace.SpanData, key string) string {
		for _, a := range s.Attrs {
			if a.Key == key {
				return a.Str()
			}
		}
		return ""
	}
	if attr(server, "fw.mcp.method") != "tools/call" || attr(server, "fw.mcp.tool") != "get_thing" || attr(inner, "http.route") != "/api/things/{thingId}" {
		t.Errorf("attributes: %+v %+v", server.Attrs, inner.Attrs)
	}
	for _, want := range []string{
		`fw_mcp_tool_calls_total{tool="get_thing",outcome="ok"} 1`,
		`fw_mcp_tool_calls_total{tool="get_thing",outcome="error"} 1`,
		`fw_mcp_requests_total{method="tools/call",outcome="ok"} 2`,
		`fw_mcp_tool_call_duration_seconds_count{tool="get_thing"} 2`,
	} {
		if !strings.Contains(text.String(), want) {
			t.Errorf("no %s in the metrics", want)
		}
	}
}

// ---- start-up --------------------------------------------------------------------------------------

func problemsOf(t *testing.T, err error) string {
	t.Helper()
	se, ok := errors.AsType[*fw.StartupError](err)
	if !ok {
		t.Fatalf("not a start-up error: %v", err)
	}
	var sb strings.Builder
	for _, p := range se.Problems {
		sb.WriteString(p.String() + "\n")
	}
	return sb.String()
}

func TestToolRulesAreStartupProblemsReportedTogether(t *testing.T) {
	t.Parallel()
	_, err := start(t, rigOptions{odd: true, tools: []mcp.Tool{
		mcp.ToolFor(listOp, "List-Things", "x"),
		mcp.ToolFor(getOp, "get_thing", " "),
		mcp.ToolFor(createOp, "create_thing", "Create."),
		mcp.ToolFor(deleteOp, "delete_thing", "Delete.").Writes(),
		mcp.ToolFor(bigOp, "big_thing", "Big.").Writes(),
		mcp.ToolFor(publicOp, "public_thing", "Public."),
		mcp.ToolFor(operatorsOp, "operators_thing", "Operators."),
	}})
	got := problemsOf(t, err)
	for _, want := range []string{
		"tool 'List-Things': the name must match [a-z][a-z0-9_]{0,63}",
		"tool 'get_thing' needs a description",
		"tool 'create_thing' is over a POST operation and must be marked Writes() or Destructive()",
		"tool 'delete_thing' is over a DELETE operation and must be marked Destructive()",
		"tool 'big_thing' is over a GET operation and cannot be marked as writing",
		"tool 'public_thing': its operation names no permission",
		"tool 'operators_thing': an operators-only operation cannot be a tool",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("no %q in:\n%s", want, got)
		}
	}
	_, err = start(t, rigOptions{tools: []mcp.Tool{
		mcp.ToolFor(listOp, "things", "List."),
		mcp.ToolFor(getOp, "things", "Read."),
		mcp.ToolFor(listOp, "things_again", "List again."),
	}})
	got = problemsOf(t, err)
	if !strings.Contains(got, "two tools are named 'things'") || !strings.Contains(got, "tool 'things_again' and tool 'things' are over one operation, listThings") {
		t.Errorf("duplicates:\n%s", got)
	}
	// an operation that was not declared has no schema to describe the tool from
	_, err = start(t, rigOptions{tools: []mcp.Tool{mcp.ToolFor(publicOp, "public_thing", "Public.")}})
	if got := problemsOf(t, err); !strings.Contains(got, "tool 'public_thing': its operation GET /api/public is not declared") {
		t.Errorf("an operation that is not declared:\n%s", got)
	}
}

func TestTheEndpointNeedsALimitAndItsAddresses(t *testing.T) {
	t.Parallel()
	_, err := start(t, rigOptions{noLim: true, env: map[string]string{"MCP_PUBLIC_URL": "", "MCP_AUTHORIZATION_SERVER": "http://platform.example.com"}})
	got := problemsOf(t, err)
	for _, want := range []string{
		"the MCP endpoint needs a rate limit (Options.Limit)",
		"key 'mcp.public-url': is required when mcp.enabled is true",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("no %q in:\n%s", want, got)
		}
	}
	_, err = start(t, rigOptions{env: map[string]string{"APP_ENV": "production", "MCP_AUTHORIZATION_SERVER": "http://platform.example.com"}})
	if got := problemsOf(t, err); !strings.Contains(got, "key 'mcp.authorization-server': must be https") {
		t.Errorf("a plain http authorization server outside local and test:\n%s", got)
	}
}

func TestTheEndpointIsOffUnlessEnabledAndItsToolsAreCheckedAllTheSame(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{noLim: true, env: map[string]string{"MCP_ENABLED": "false", "MCP_PUBLIC_URL": ""}})
	for _, path := range []string{"/mcp", "/.well-known/oauth-protected-resource"} {
		if a := r.send("POST", path, "all", `{"jsonrpc":"2.0","id":1,"method":"ping"}`); a.status != 404 {
			t.Errorf("%s when off: %d", path, a.status)
		}
	}
	_, err := start(t, rigOptions{env: map[string]string{"MCP_ENABLED": "false"}, tools: []mcp.Tool{mcp.ToolFor(createOp, "create_thing", "Create.")}})
	if got := problemsOf(t, err); !strings.Contains(got, "must be marked Writes() or Destructive()") {
		t.Errorf("a tool mistake with the endpoint off:\n%s", got)
	}
}
