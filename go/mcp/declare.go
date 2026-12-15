package mcp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// ModuleID is the MCP module's id; it claims the configuration component "mcp".
const ModuleID = "mcp"

// IssuerAudienceSetting is the transition setting of MCP contract section 4.4: true, the endpoint
// also accepts a token whose audience is the platform's issuer, as an agent held before the
// platform issued tokens for a resource (RFC 8707). Off by default; it is removed in the release
// after next, so an agent's service account must ask for a token with resource set to the
// endpoint's URL.
const IssuerAudienceSetting = "mcp.accept-issuer-audience"

var literalPath = regexp.MustCompile(`^(/[A-Za-z0-9._~-]+)+$`)

// Declared is the MCP module's declaration, from [Declare]: the mcp.* settings and the tools.
type Declared struct {
	web *httpfw.Declared

	enabled     config.Handle[bool]
	path        config.Handle[string]
	publicURL   config.Handle[string]
	authServer  config.Handle[string]
	issuerAud   config.Handle[bool]
	origins     config.Handle[[]string]
	maxResult   config.Handle[int64]
	mu          sync.Mutex
	tools       []Tool
	instruction string
	version     string
}

// Declare declares the MCP module: the settings mcp.enabled (default false: the endpoint does not
// exist), mcp.path, mcp.public-url, mcp.authorization-server, mcp.accept-issuer-audience,
// mcp.allowed-origins and mcp.max-result-bytes, the claim on the "mcp" component, and the declaration-phase command
// mcp-tools, which prints every tool as tools/list would answer a caller holding every permission.
// web is the HTTP module's declaration: a tool's schema comes from its OpenAPI document.
func Declare(app *fw.App, web *httpfw.Declared) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent("mcp")
	d := &Declared{
		web:     web,
		version: "0",
		enabled: config.Declare(m, config.Bool("mcp.enabled", "Serve the application's tools to agents over MCP.").WithDefault(false)),
		path: config.Declare(m, config.String("mcp.path", "Path of the MCP endpoint: literal segments, no trailing slash.").
			WithDefault("/mcp").Checked(func(p string) string {
			if !literalPath.MatchString(p) {
				return "must be literal segments such as /mcp"
			}
			return ""
		})),
		publicURL: config.Declare(m, config.String("mcp.public-url",
			"The MCP endpoint's public URL; defaults to auth.public-base-url followed by mcp.path.")),
		authServer: config.Declare(m, config.String("mcp.authorization-server",
			"The FlowCatalyst platform's base URL, where an agent signs in; defaults to auth.issuer.")),
		issuerAud: config.Declare(m, config.Bool(IssuerAudienceSetting,
			"Transition, for one release: the MCP endpoint also accepts a token issued for the platform (audience the issuer), "+
				"not for the endpoint. Removed in the release after next.").WithDefault(false)),
		origins: config.Declare(m, config.StringList("mcp.allowed-origins",
			"Origins (scheme://host[:port]) a browser-based MCP client may call from; a request with any other Origin is refused.").
			WithDefault([]string{}).Checked(checkOrigins)),
		maxResult: config.Declare(m, config.Int64("mcp.max-result-bytes", "Largest tool result returned, in bytes.").
			WithDefault(256<<10).Checked(config.Between[int64](1024, 4<<20))),
	}
	m.DeclarationCommand("mcp-tools", d.toolsCommand)
	return d
}

func checkOrigins(origins []string) string {
	for _, o := range origins {
		u, err := url.Parse(o)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || o != u.Scheme+"://"+u.Host {
			return "'" + o + "' is not an origin: scheme://host[:port], nothing after it"
		}
	}
	return ""
}

// Tools declares tools, once each. Declare them at declaration time, with the operations.
func (d *Declared) Tools(tools ...Tool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.tools = append(d.tools, tools...)
}

// Instructions sets the text an agent is given about the server as a whole: what the application
// is and how its tools fit together. It is written in code; never put stored data in it.
func (d *Declared) Instructions(text string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.instruction = text
}

// Version sets the version an agent is told the server has (default "0").
func (d *Declared) Version(v string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.version = v
}

// compiled checks the declared tools and describes them.
func (d *Declared) compiled() ([]*spec, []string) {
	d.mu.Lock()
	tools := slices.Clone(d.tools)
	d.mu.Unlock()
	var problems []string
	for _, t := range tools {
		if t.op != nil && !d.web.Declares(t.op) {
			info := t.op.Info()
			problems = append(problems, "tool '"+t.name+"': its operation "+info.Method+" "+info.Pattern+" is not declared (Declared.Operations)")
		}
	}
	if len(problems) > 0 {
		return nil, problems
	}
	doc, docProblems := d.web.OperationsDocument()
	if len(docProblems) > 0 {
		for _, p := range docProblems {
			problems = append(problems, "the OpenAPI document the tools are described from cannot be written: "+p)
		}
		return nil, problems
	}
	return compile(tools, doc)
}

// toolsCommand is the mcp-tools command: mcp-tools [--out <file>].
func (d *Declared) toolsCommand(_ context.Context, args []string, out io.Writer) int {
	var file string
	switch {
	case len(args) == 0:
	case len(args) == 2 && args[0] == "--out":
		file = args[1]
	default:
		fmt.Fprintln(out, "usage: mcp-tools [--out <file>]")
		return 2
	}
	specs, problems := d.compiled()
	if len(problems) > 0 {
		fmt.Fprintf(os.Stderr, "the tools cannot be listed: %d problem(s)\n", len(problems))
		for _, p := range problems {
			fmt.Fprintln(os.Stderr, "  - "+p)
		}
		return 1
	}
	doc := toolsDocument(specs)
	if err := doc.Indent(); err != nil {
		fmt.Fprintln(os.Stderr, "the tools cannot be listed: "+err.Error())
		return 1
	}
	doc = append(doc, '\n')
	if file == "" {
		_, _ = out.Write(doc)
		return 0
	}
	if err := os.WriteFile(file, doc, 0o644); err != nil { //nolint:gosec // a committed, public document
		fmt.Fprintln(os.Stderr, "cannot write "+file+": "+err.Error())
		return 1
	}
	return 0
}

// Options are what the application gives the endpoint in code.
type Options struct {
	// Limit is the endpoint's rate limit, required: a route middleware, usually
	// ratelimit.Middleware(limiter, ratelimit.Principal()). Every MCP request passes it once.
	Limit httpfw.Middleware
}

// Build returns the module's routes: the endpoint and the protected resource metadata, or an empty
// table when mcp.enabled is false. Add the table to the server's. Every problem (a tool that
// breaks a rule, no limit, a missing public URL or authorization server) is reported at once as a
// *fw.StartupError.
func (d *Declared) Build(b *fw.Boot, opts Options) (*httpfw.Routes, error) {
	routes := httpfw.NewRoutes(ModuleID)
	var problems []fw.Problem
	add := func(key, message string) {
		problems = append(problems, config.Problem{Module: ModuleID, Key: key, Message: message})
	}
	specs, toolProblems := d.compiled()
	for _, p := range toolProblems {
		add("tools", p)
	}
	if !d.enabled.Get(b) {
		// the tools are checked all the same: a mistake is found where the endpoint is off
		if len(problems) > 0 {
			return nil, &fw.StartupError{Problems: problems}
		}
		return routes, nil
	}
	if opts.Limit == nil {
		add("limit", "the MCP endpoint needs a rate limit (Options.Limit)")
	}
	path := d.path.Get(b)
	local := b.Environment() == "local" || b.Environment() == "test"
	resource, msg := d.resource(b)
	if msg != "" {
		add(d.publicURL.Setting().Key(), msg)
	}
	issuer := d.settingOr(b, d.authServer, "auth.issuer", "")
	if msg := checkURL(issuer, local); msg != "" {
		add(d.authServer.Setting().Key(), msg)
	}
	door, err := fw.ParsePermission(b.AppName() + ":admin:mcp:call")
	if err != nil {
		add("permission", "the application's name cannot be the first part of a permission: "+err.Error())
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	d.mu.Lock()
	instructions, version := d.instruction, d.version
	d.mu.Unlock()
	allowedBy := ""
	if d.issuerAud.Get(b) {
		allowedBy = IssuerAudienceSetting
	}
	s, err := newServer(b, serverConfig{
		path: path, resource: resource, issuerAllowedBy: allowedBy, issuer: issuer, origins: d.origins.Get(b), maxResult: d.maxResult.Get(b),
		door: door, specs: specs, instructions: instructions, version: version,
	})
	if err != nil {
		return nil, err
	}
	s.mount(routes, opts.Limit)
	return routes, nil
}

// resource is the endpoint's canonical URI (contract section 4.4), from mcp.public-url or its
// default; the message says what is wrong, "" when nothing is.
func (d *Declared) resource(b *fw.Boot) (string, string) {
	public := d.settingOr(b, d.publicURL, "auth.public-base-url", d.path.Get(b))
	local := b.Environment() == "local" || b.Environment() == "test"
	if msg := checkURL(public, local); msg != "" {
		return "", msg
	}
	resource, err := CanonicalResource(public)
	if err != nil {
		return "", "is not acceptable as a resource the platform can issue tokens for: it " + err.Error()
	}
	return resource, ""
}

// ProtectedResource is the MCP endpoint as the platform registers it (the platform's MCP
// authorization specification, section 2.1): its canonical URI, which a resource token carries as
// aud, and the name a person is shown when approving an agent. A value.
type ProtectedResource struct {
	URI  string
	Name string
}

// ProtectedResource returns the endpoint as the flowcatalyst module syncs it
// (POST /api/applications/{app}/resources/sync): the canonical mcp.public-url and "{application}
// tools". false when mcp.enabled is false: nothing is synced then. An error when the public URL is
// missing or not acceptable, the problem [Declared.Build] reports.
func (d *Declared) ProtectedResource(b *fw.Boot) (ProtectedResource, bool, error) {
	if !d.enabled.Get(b) {
		return ProtectedResource{}, false, nil
	}
	resource, msg := d.resource(b)
	if msg != "" {
		return ProtectedResource{}, false, errors.New(d.publicURL.Setting().Key() + " " + msg)
	}
	return ProtectedResource{URI: resource, Name: b.AppName() + " tools"}, true, nil
}

// settingOr returns the setting's value, or the value of another module's string setting followed
// by suffix, or "".
func (d *Declared) settingOr(b *fw.Boot, h config.Handle[string], fallbackKey, suffix string) string {
	if v, ok := h.Lookup(b); ok && strings.TrimSpace(v) != "" {
		return v
	}
	if v, ok := b.ConfigValue(fallbackKey); ok {
		if s, isString := v.(string); isString && s != "" {
			return strings.TrimSuffix(s, "/") + suffix
		}
	}
	return ""
}

// checkURL says what is wrong with an absolute http(s) URL, "" when nothing is.
func checkURL(raw string, local bool) string {
	if raw == "" {
		return "is required when mcp.enabled is true"
	}
	u, err := url.Parse(raw)
	switch {
	case err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https"):
		return "must be an absolute http or https URL"
	case u.Scheme == "http" && !local:
		return "must be https (http is allowed only when APP_ENV is local or test)"
	case u.User != nil || u.RawQuery != "" || u.Fragment != "":
		return "must carry no user, query or fragment"
	}
	return ""
}
