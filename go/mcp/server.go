package mcp

import (
	"bytes"
	"encoding/base64"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
)

// the protocol revisions the endpoint serves (contract section 3.1)
const (
	revisionStateless = "2026-07-28"
	revisionLatestOld = "2025-11-25"
)

var (
	oldRevisions = []string{revisionLatestOld, "2025-06-18", "2025-03-26"}
	allRevisions = append([]string{revisionStateless}, oldRevisions...)
)

// keys of a request's and a result's _meta in the 2026-07-28 revision
const (
	metaProtocolVersion    = "io.modelcontextprotocol/protocolVersion"
	metaClientCapabilities = "io.modelcontextprotocol/clientCapabilities"
	metaServerInfo         = "io.modelcontextprotocol/serverInfo"
)

// JSON-RPC and MCP error codes
const (
	codeParseError         = -32700
	codeInvalidRequest     = -32600
	codeMethodNotFound     = -32601
	codeInvalidParams      = -32602
	codeHeaderMismatch     = -32020
	codeUnsupportedVersion = -32022
)

const (
	headerProtocolVersion = "Mcp-Protocol-Version"
	headerMethod          = "Mcp-Method"
	headerName            = "Mcp-Name"
	listTTLMillis         = 300_000
	wellKnown             = "/.well-known/oauth-protected-resource"
)

type serverConfig struct {
	path, issuer string
	// resource is the canonical mcp.public-url: the audience a token must name (section 4.4)
	resource string
	// issuerAllowedBy names the transition setting when it is on, "" otherwise
	issuerAllowedBy       string
	origins               []string
	maxResult             int64
	door                  fw.Permission
	specs                 []*spec
	instructions, version string
}

// server is the endpoint: stateless, one JSON answer per request.
type server struct {
	cfg        serverConfig
	log        *slog.Logger
	clock      fw.Clock
	byName     map[string]*spec
	serverInfo jsontext.Value
	metadata   []byte
	challenge  string // the resource_metadata parameter of every WWW-Authenticate
	requests   *metrics.Counter
	calls      *metrics.Counter
	durations  *metrics.Timer
}

func newServer(b *fw.Boot, cfg serverConfig) (*server, error) {
	s := &server{cfg: cfg, log: b.Logger(ModuleID), clock: b.Clock(), byName: map[string]*spec{}}
	for _, sp := range cfg.specs {
		s.byName[sp.tool.name] = sp
	}
	info := objectWriter{}
	info.add("name", mustJSON(b.AppName()))
	info.add("version", mustJSON(cfg.version))
	s.serverInfo = info.value()

	public, err := url.Parse(cfg.resource)
	if err != nil {
		return nil, startupProblem("mcp.public-url", "must be an absolute http or https URL")
	}
	s.challenge = `resource_metadata="` + public.Scheme + "://" + public.Host + wellKnown + strings.TrimSuffix(public.EscapedPath(), "/") + `"`
	scopes := []string{cfg.door.String()}
	for _, sp := range cfg.specs {
		if p := sp.permission.String(); !slices.Contains(scopes, p) {
			scopes = append(scopes, p)
		}
	}
	md := objectWriter{}
	md.add("resource", mustJSON(cfg.resource))
	md.add("authorization_servers", mustJSON([]string{cfg.issuer}))
	md.add("scopes_supported", mustJSON(scopes))
	md.add("bearer_methods_supported", mustJSON([]string{"header"}))
	md.add("resource_name", mustJSON(b.AppName()))
	s.metadata = md.value()

	reg := b.Metrics()
	if s.requests, err = reg.Counter("fw_mcp_requests_total", "MCP requests by method and outcome.", "method", "outcome"); err != nil {
		return nil, startupProblem("metrics", err.Error())
	}
	if s.calls, err = reg.Counter("fw_mcp_tool_calls_total", "MCP tool calls by tool and outcome.", "tool", "outcome"); err != nil {
		return nil, startupProblem("metrics", err.Error())
	}
	if s.durations, err = reg.Timer("fw_mcp_tool_call_duration_seconds", "MCP tool call duration by tool.", "tool"); err != nil {
		return nil, startupProblem("metrics", err.Error())
	}
	return s, nil
}

func startupProblem(key, message string) error {
	return &fw.StartupError{Problems: []fw.Problem{config.Problem{Module: ModuleID, Key: key, Message: message}}}
}

// mount registers the endpoint, the protected resource metadata and the guard.
func (s *server) mount(routes *httpfw.Routes, limit httpfw.Middleware) {
	routes.Use(s.guard)
	audience := httpfw.ResourceAudience{Resource: s.cfg.resource, IssuerAllowedBy: s.cfg.issuerAllowedBy}
	routes.HandleContext("POST "+s.cfg.path, s.serve, httpfw.ForResource(audience), httpfw.With(limit))
	routes.Handle("GET "+wellKnown+s.cfg.path, s.resourceMetadata)
	routes.Handle("GET "+wellKnown, s.resourceMetadata)
}

func (s *server) resourceMetadata(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Cache-Control", "public, max-age=300")
	return writeJSON(w, http.StatusOK, s.metadata)
}

// guard is global middleware that acts on the endpoint's path only, before the caller is resolved:
// it refuses an origin that is not allowed and a request without a bearer token, and adds the
// challenge to every 401 (contract sections 3.3, 4.1 and 4.2).
func (s *server) guard(next httpfw.HandlerFunc) httpfw.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) error {
		if r.URL.Path != s.cfg.path {
			return next(w, r)
		}
		if origin := r.Header.Get("Origin"); origin != "" && !slices.Contains(s.cfg.origins, origin) {
			s.requests.With("-", "refused").Inc()
			return httpfw.Forbidden("ORIGIN_NOT_ALLOWED", "this origin may not call the MCP endpoint")
		}
		if r.Method == http.MethodPost && !hasBearer(r) {
			s.requests.With("-", "refused").Inc()
			w.Header().Set("WWW-Authenticate", "Bearer "+s.challenge)
			return httpfw.Unauthenticated("a bearer token is required")
		}
		err := next(w, r)
		if se, ok := errors.AsType[httpfw.ServiceError](err); ok && se.Status() == http.StatusUnauthorized {
			w.Header().Set("WWW-Authenticate", "Bearer "+s.challenge)
		}
		return err
	}
}

func hasBearer(r *http.Request) bool {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	return ok && strings.EqualFold(scheme, "Bearer") && strings.TrimSpace(token) != ""
}

// insufficient answers 403 for a missing permission, with the challenge that names it as a scope.
func (s *server) insufficient(w http.ResponseWriter, p fw.Permission) error {
	w.Header().Set("WWW-Authenticate", `Bearer error="insufficient_scope", scope="`+p.String()+`", `+s.challenge)
	return httpfw.Forbidden("FORBIDDEN", "this needs the permission "+p.String())
}

// message is one JSON-RPC message as a client sends it.
type message struct {
	JSONRPC string         `json:"jsonrpc"`
	ID      jsontext.Value `json:"id"`
	Method  string         `json:"method"`
	Params  jsontext.Value `json:"params"`
	Result  jsontext.Value `json:"result"`
	Error   jsontext.Value `json:"error"`
}

// call is what one request is served with.
type call struct {
	w      http.ResponseWriter
	r      *http.Request
	cx     fw.Context
	msg    message
	meta   map[string]jsontext.Value
	modern bool // served by the 2026-07-28 rules
}

func (s *server) serve(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	if !cx.HasPermission(s.cfg.door) {
		s.requests.With("-", "refused").Inc()
		return s.insufficient(w, s.cfg.door)
	}
	body, err := httpfw.ReadBody(r)
	if err != nil {
		return err
	}
	c := &call{w: w, r: r, cx: cx}
	if trimmed := bytes.TrimSpace(body); len(trimmed) > 0 && trimmed[0] == '[' {
		return s.fail(c, "-", http.StatusBadRequest, codeInvalidRequest, "a batch is not accepted; send one message", nil)
	}
	if err := json.Unmarshal(body, &c.msg); err != nil {
		if _, syntax := errors.AsType[*jsontext.SyntacticError](err); syntax {
			return s.fail(c, "-", http.StatusBadRequest, codeParseError, "the body is not valid JSON", nil)
		}
		return s.fail(c, "-", http.StatusBadRequest, codeInvalidRequest, "the body is not a JSON-RPC message", nil)
	}
	header := r.Header.Get(headerProtocolVersion)
	if c.msg.JSONRPC != "2.0" || !validID(c.msg.ID) {
		return s.fail(c, "-", http.StatusBadRequest, codeInvalidRequest, "the body is not a JSON-RPC 2.0 message", nil)
	}
	if c.msg.Method == "" {
		// a response sent by the client: there is nothing it could answer
		if (len(c.msg.Result) == 0 && len(c.msg.Error) == 0) || header == revisionStateless {
			return s.fail(c, "-", http.StatusBadRequest, codeInvalidRequest, "the message has no method", nil)
		}
		return s.accepted(c, "notification")
	}
	if len(c.msg.ID) == 0 {
		return s.accepted(c, "notification")
	}
	label := methodLabel(c.msg.Method)
	trace.SpanFromContext(r.Context()).SetAttr(trace.String("fw.mcp.method", label))
	if len(c.msg.Params) > 0 {
		var p struct {
			Meta map[string]jsontext.Value `json:"_meta"`
		}
		if err := json.Unmarshal(c.msg.Params, &p); err != nil {
			return s.fail(c, label, http.StatusOK, codeInvalidParams, "params must be an object", nil)
		}
		c.meta = p.Meta
	}
	_, c.modern = c.meta[metaProtocolVersion]
	if c.msg.Method == "initialize" {
		c.modern = false // the handshake of the older revisions, whatever else the request carries
	}
	if c.modern {
		if done, err := s.checkModern(c, label, header); done {
			return err
		}
	} else if header != "" && !slices.Contains(allRevisions, header) {
		return s.fail(c, label, http.StatusBadRequest, codeInvalidRequest, "Unsupported protocol version", supportedData(header))
	}
	switch {
	case c.msg.Method == "server/discover" && c.modern:
		return s.discover(c)
	case c.msg.Method == "initialize":
		return s.initialize(c)
	case c.msg.Method == "ping" && !c.modern:
		return s.reply(c, label, jsontext.Value(`{}`))
	case c.msg.Method == "tools/list":
		return s.listTools(c)
	case c.msg.Method == "tools/call":
		return s.callTool(c)
	}
	status := http.StatusOK
	if c.modern {
		status = http.StatusNotFound
	}
	return s.fail(c, label, status, codeMethodNotFound, "Method not found", nil)
}

// checkModern applies the header rules of the 2026-07-28 revision (contract section 3.3). done is
// true when the request was answered.
func (s *server) checkModern(c *call, label, header string) (done bool, err error) {
	version := unquote(c.meta[metaProtocolVersion])
	switch {
	case header == "" || header != version:
		return true, s.fail(c, label, http.StatusBadRequest, codeHeaderMismatch, "the MCP-Protocol-Version header does not match the request's protocol version", nil)
	case version != revisionStateless:
		return true, s.fail(c, label, http.StatusBadRequest, codeUnsupportedVersion, "Unsupported protocol version", supportedData(version))
	case c.r.Header.Get(headerMethod) != c.msg.Method:
		return true, s.fail(c, label, http.StatusBadRequest, codeHeaderMismatch, "the Mcp-Method header does not match the request's method", nil)
	}
	if _, ok := c.meta[metaClientCapabilities]; !ok {
		return true, s.fail(c, label, http.StatusBadRequest, codeInvalidParams, "Missing "+metaClientCapabilities, nil)
	}
	return false, nil
}

func supportedData(requested string) jsontext.Value {
	o := objectWriter{}
	o.add("supported", mustJSON(allRevisions))
	o.add("requested", mustJSON(clip(requested, 32)))
	return o.value()
}

func (s *server) discover(c *call) error {
	o := objectWriter{}
	o.add("supportedVersions", mustJSON(allRevisions))
	o.add("capabilities", jsontext.Value(`{"tools":{}}`))
	if s.cfg.instructions != "" {
		o.add("instructions", mustJSON(s.cfg.instructions))
	}
	o.add("ttlMs", mustJSON(listTTLMillis))
	o.add("cacheScope", mustJSON("public"))
	return s.result(c, "server/discover", o)
}

func (s *server) initialize(c *call) error {
	var p struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if len(c.msg.Params) > 0 {
		if err := json.Unmarshal(c.msg.Params, &p); err != nil {
			return s.fail(c, "initialize", http.StatusOK, codeInvalidParams, "params must be an object", nil)
		}
	}
	version := revisionLatestOld
	if slices.Contains(oldRevisions, p.ProtocolVersion) {
		version = p.ProtocolVersion
	}
	o := objectWriter{}
	o.add("protocolVersion", mustJSON(version))
	o.add("capabilities", jsontext.Value(`{"tools":{}}`))
	o.add("serverInfo", s.serverInfo)
	if s.cfg.instructions != "" {
		o.add("instructions", mustJSON(s.cfg.instructions))
	}
	return s.reply(c, "initialize", o.value())
}

func (s *server) listTools(c *call) error {
	var p struct {
		Cursor *string `json:"cursor"`
	}
	if len(c.msg.Params) > 0 {
		if err := json.Unmarshal(c.msg.Params, &p); err != nil || p.Cursor != nil {
			return s.fail(c, "tools/list", http.StatusOK, codeInvalidParams, "Invalid cursor", nil)
		}
	}
	var visible []*spec
	for _, sp := range s.cfg.specs {
		if c.cx.HasPermission(sp.permission) {
			visible = append(visible, sp)
		}
	}
	o := objectWriter{}
	o.add("tools", toolsArray(visible))
	if c.modern {
		o.add("ttlMs", mustJSON(listTTLMillis))
		o.add("cacheScope", mustJSON("private"))
	}
	return s.result(c, "tools/list", o)
}

// toolsArray writes the tools as a JSON array, in the order declared.
func toolsArray(specs []*spec) jsontext.Value {
	out := []byte{'['}
	for i, sp := range specs {
		if i > 0 {
			out = append(out, ',')
		}
		out = append(out, sp.listed...)
	}
	return append(out, ']')
}

// toolsDocument is what the mcp-tools command prints.
func toolsDocument(specs []*spec) jsontext.Value {
	o := objectWriter{}
	o.add("tools", toolsArray(specs))
	return o.value()
}

// result answers a request with a result object; by the 2026-07-28 rules it is complete and names
// the server.
func (s *server) result(c *call, label string, o objectWriter) error {
	if !c.modern {
		return s.reply(c, label, o.value())
	}
	full := objectWriter{}
	full.add("resultType", mustJSON("complete"))
	full.merge(o)
	meta := objectWriter{}
	meta.add(metaServerInfo, s.serverInfo)
	full.add("_meta", meta.value())
	return s.reply(c, label, full.value())
}

func (s *server) reply(c *call, label string, result jsontext.Value) error {
	s.requests.With(label, "ok").Inc()
	o := objectWriter{}
	o.add("jsonrpc", mustJSON("2.0"))
	o.add("id", c.msg.ID)
	o.add("result", result)
	return writeJSON(c.w, http.StatusOK, o.value())
}

// fail answers with a JSON-RPC error.
func (s *server) fail(c *call, label string, status, code int, message string, data jsontext.Value) error {
	s.requests.With(label, "error").Inc()
	e := objectWriter{}
	e.add("code", mustJSON(code))
	e.add("message", mustJSON(message))
	if data != nil {
		e.add("data", data)
	}
	o := objectWriter{}
	o.add("jsonrpc", mustJSON("2.0"))
	if id := c.msg.ID; len(id) > 0 && validID(id) {
		o.add("id", id)
	} else {
		o.add("id", jsontext.Value(`null`))
	}
	o.add("error", e.value())
	return writeJSON(c.w, status, o.value())
}

func (s *server) accepted(c *call, label string) error {
	s.requests.With(label, "ok").Inc()
	c.w.WriteHeader(http.StatusAccepted)
	return nil
}

func writeJSON(w http.ResponseWriter, status int, body []byte) error {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, err := w.Write(body)
	return err
}

// validID reports whether id is absent, a string or a number.
func validID(id jsontext.Value) bool {
	if len(id) == 0 {
		return true
	}
	k := id.Kind()
	return k == jsontext.KindString || k == jsontext.KindNumber
}

// methodLabel is a method as a metric label and a span attribute: one of the methods served, else
// "other", so that a caller cannot make label values.
func methodLabel(method string) string {
	switch method {
	case "server/discover", "initialize", "ping", "tools/list", "tools/call":
		return method
	}
	return "other"
}

// unquote returns a JSON string's text, "" for any other value.
func unquote(v jsontext.Value) string {
	var s string
	if len(v) == 0 || v.Kind() != jsontext.KindString || json.Unmarshal(v, &s) != nil {
		return ""
	}
	return s
}

func clip(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// headerValue decodes a header that mirrors a request value: plain, or =?base64?...?= for a value
// that is not ASCII.
func headerValue(v string) string {
	if rest, ok := strings.CutPrefix(v, "=?base64?"); ok {
		if enc, ok := strings.CutSuffix(rest, "?="); ok {
			if b, err := base64.StdEncoding.DecodeString(enc); err == nil {
				return string(b)
			}
		}
	}
	return v
}
