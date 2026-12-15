package doclinks

import (
	"context"
	"embed"
	"errors"
	"io/fs"
	"log/slog"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/partitions"
)

// ModuleID is the module's id; it claims the configuration component "document-links" and
// contributes the migration set that creates fw_document_links.
const ModuleID = "document-links"

// The module's fixed values (contract sections 4.3, 5 and 6).
const (
	// TableName is the table of the links.
	TableName = "fw_document_links"
	// IDPrefix is the prefix of a link's id: dl_<TSID>. The table is partitioned on it.
	IDPrefix = "dl"
	// RedirectExpiry is how long the signed URL of a redirect works: made for one request, never
	// cached or reused.
	RedirectExpiry = time.Minute
	// DefaultExpiry is a link's expiry when [Expires] is not given.
	DefaultExpiry = 30 * 24 * time.Hour
	// MinExpiry and MaxExpiry bound [Expires].
	MinExpiry = time.Hour
	MaxExpiry = 90 * 24 * time.Hour
	// MaxUsesLimit is the highest use limit [MaxUses] takes.
	MaxUsesLimit = 1000
	// Retention is how long a partition of the table is kept: the longest expiry and 15 days in
	// which support can still see that a link expired or was used. The module's, not the
	// application's: shorter would drop live links.
	Retention = 105 * 24 * time.Hour
	// DefaultPath is document-links.path's default.
	DefaultPath = "/document-links"
)

var idPrefix = fw.MustIDPrefix(IDPrefix)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's migration set: the table fw_document_links.
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err) // embedded above
	}
	return sub
}

// Table is the declaration of fw_document_links for the partition manager: partitioned on the id,
// by week, four weeks created ahead, dropped after [Retention]. Give it to partitions.WithTable;
// [Declared.Build] refuses to start without it. Expired and used-up rows are not deleted one by one:
// the route refuses them and the partition manager drops them by week.
func Table() partitions.Table {
	return partitions.Table{
		Name: TableName, By: partitions.ByID(IDPrefix), Interval: partitions.Week, Ahead: 4,
		Retention: partitions.DropAfter(Retention),
	}
}

// Declared is the module's declaration, from [Declare]: its settings, its migration set and the
// client prefix.
type Declared struct {
	baseURL config.Handle[string]
	path    config.Handle[string]
	prefix  func(fw.ClientID) string
}

// DeclareOption sets a fact of the module that is code.
type DeclareOption func(*Declared)

// ClientPrefix sets where a client's objects lie: a link's key must start with prefix(client)
// (contract section 4.2). The answer must end with "/" ("clients/c1" is also a prefix of
// "clients/c10/..."); Build checks it for a test client. Default [DefaultClientPrefix].
func ClientPrefix(prefix func(fw.ClientID) string) DeclareOption {
	return func(d *Declared) { d.prefix = prefix }
}

// DefaultClientPrefix is "clients/{client}/", the layout of the client-lifecycle exports and purge
// prefixes.
func DefaultClientPrefix(c fw.ClientID) string { return "clients/" + c.String() + "/" }

// Declare declares the module: the settings document-links.public-base-url and
// document-links.path, the claim on the component "document-links" and the migration set. Declare
// it after the database module, before Start.
func Declare(app *fw.App, opts ...DeclareOption) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent(ModuleID)
	m.Migrations(Migrations())
	d := &Declared{
		baseURL: config.Declare(m, config.String("document-links.public-base-url",
			"Where readers reach the application: an absolute https URL without query or fragment (http only when APP_ENV is local or test). Defaults to auth.public-base-url.")),
		path: config.Declare(m, config.String("document-links.path",
			"The base path of the document-link route: literal segments, starting with / and not ending with one.").WithDefault(DefaultPath)),
		prefix: DefaultClientPrefix,
	}
	for _, o := range opts {
		if o != nil {
			o(d)
		}
	}
	return d
}

// ClientGate is what the route asks about a link's client: *clientlifecycle.Registry has it, so
// this package does not import that one.
type ClientGate interface {
	OnlyActive(ctx context.Context, clients []fw.ClientID) ([]fw.ClientID, error)
}

// Options are what [Declared.Build] works with beyond the settings: code, not configuration.
type Options struct {
	// Limit is the route's rate limit (ratelimit.Middleware, keyed by the caller's address):
	// required. With more than one replica use the Redis limiter.
	Limit httpfw.Middleware
	// Clients is the client-lifecycle registry: a link whose client is not ACTIVE gets the one
	// answer. Optional: without it links work until they expire or are revoked.
	Clients ClientGate
	// RefusalPage, when set, is the page of the one answer for the request's language (the first
	// tag of Accept-Language, lower case, "" when there is none). It never sees the link, so it
	// cannot vary by reason; it must answer the same bytes for the same language. nil or an empty
	// answer is the framework's page ([DefaultRefusalPage]).
	RefusalPage func(lang string) []byte
}

// Links is the built module: it makes links ([Links.New]), writes them outside a use case
// ([Links.Write]), revokes them ([Links.Revoke]) and serves the route ([Links.Routes]).
type Links struct {
	db       *database.DB
	stores   *objectstore.Stores
	signs    map[string]bool
	clock    fw.Clock
	ids      *fw.Ids
	log      *slog.Logger
	base     string // the public base URL and the path: a link is base + "/" + id + "?k=" + secret
	prefix   func(fw.ClientID) string
	gate     ClientGate
	page     func(string) []byte
	open     httpfw.HandlerFunc // the route after the method check: the limit, then the link
	routes   *httpfw.Routes
	created  *metrics.Counter
	revoked  *metrics.Counter
	requests *metrics.Counter
}

var literalPath = regexp.MustCompile(`^(/[A-Za-z0-9][A-Za-z0-9._-]*)+$`)

// prefixCheckClient is the client the client prefix function is asked about at Build.
var prefixCheckClient = fw.MustClientID("client-prefix-check")

// Build builds the module on db, the database fw_document_links is in (the default instance).
// parts is the partition manager, which must have been given [Table]; stores are the object stores
// the links name. Every problem is returned at once as a *fw.StartupError: no public base URL, a
// base URL that is not https outside local and test, a malformed path, no rate limit, the table not
// registered with the partition manager, no object stores, no database, a client prefix whose
// answer for a test client does not end with "/". Call it after database.Migrate,
// partitions.Build and objectstore.Build.
func (d *Declared) Build(ctx context.Context, b *fw.Boot, db *database.DB, parts *partitions.Partitions,
	stores *objectstore.Stores, opts Options,
) (*Links, error) {
	var problems []fw.Problem
	add := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	if d == nil {
		add("", "doclinks Build called with a nil *Declared; call doclinks.Declare(app) before Start")
		return nil, &fw.StartupError{Problems: problems}
	}
	env := b.Environment()
	local := env == "local" || env == "test"
	base, set := d.baseURL.Lookup(b)
	base = strings.TrimSpace(base)
	if !set || base == "" {
		if v, ok := b.ConfigValue("auth.public-base-url"); ok {
			base, _ = v.(string)
			base = strings.TrimSpace(base)
		}
	}
	switch msg := checkBaseURL(base, local); {
	case base == "":
		add("document-links.public-base-url", "no public base URL: set document-links.public-base-url (or auth.public-base-url), where readers reach the application")
	case msg != "":
		add("document-links.public-base-url", msg)
	}
	path := d.path.Get(b)
	if !literalPath.MatchString(path) {
		add("document-links.path", "must be literal segments, starting with / and not ending with one, such as /document-links")
	}
	if opts.Limit == nil {
		add("document-links", "no rate limit: give doclinks.Options{Limit: ...} (ratelimit.Middleware keyed by ratelimit.ClientAddress(); the Redis limiter with more than one replica)")
	}
	if db == nil {
		add("document-links", "Build needs the database "+TableName+" is in")
	}
	if parts == nil || !slices.Contains(parts.Tables(), TableName) {
		add(TableName, "the table "+TableName+" is not registered with the partition manager: add partitions.WithTable(doclinks.Table()) to partitions.Build, and build the partitions before this module")
	}
	if stores == nil {
		add("document-links", "no object stores: give Build the application's *objectstore.Stores")
	}
	prefix := d.prefix
	if prefix == nil {
		prefix = DefaultClientPrefix
	}
	if p := prefix(prefixCheckClient); !strings.HasSuffix(p, "/") || p == "/" {
		add("document-links", "the client prefix function must answer a prefix that ends with / (\"clients/c1\" is also a prefix of \"clients/c10/...\"); for a test client it answered "+quote(p))
	}
	l := &Links{
		db: db, stores: stores, signs: map[string]bool{}, clock: b.Clock(), ids: b.Ids(), log: b.Logger(ModuleID),
		base: linkBase(base, path), prefix: prefix, gate: opts.Clients, page: opts.RefusalPage,
	}
	var err error
	if l.created, err = b.Metrics().Counter("fw_document_links_created_total", "Document links written."); err != nil {
		add("document-links", err.Error())
	}
	if l.revoked, err = b.Metrics().Counter("fw_document_links_revoked_total", "Document links revoked (rows)."); err != nil {
		add("document-links", err.Error())
	}
	if l.requests, err = b.Metrics().Counter("fw_document_links_requests_total",
		"Requests of the document-link route, by outcome (redirected, refused, failed) and, for a refusal, its reason.", "outcome", "reason"); err != nil {
		add("document-links", err.Error())
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	l.probeStores(ctx)
	l.open = opts.Limit(l.serveLink)
	l.routes = l.buildRoutes(path)
	return l, nil
}

// probeStores finds the stores that can sign a read URL: a driver without the capability, and a
// memory or folder store without the signed routes, cannot (CANNOT_SIGN). The probe signs a URL
// that is thrown away.
func (l *Links) probeStores(ctx context.Context) {
	for _, name := range l.stores.Names() {
		store, err := l.stores.Get(name)
		if err != nil {
			continue
		}
		_, err = objectstore.ReadURL(ctx, store, "document-links/probe", objectstore.ReadURLOptions{Expires: RedirectExpiry})
		l.signs[name] = !errors.Is(err, objectstore.ErrUnsupported)
	}
}

// Routes returns the module's route, to mount with the HTTP module: GET {path}/{id}, and every
// other method of that path answered 405.
func (l *Links) Routes() *httpfw.Routes { return l.routes }

// checkBaseURL says what is wrong with a public base URL, "" when nothing is.
func checkBaseURL(raw string, local bool) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	switch {
	case err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "":
		return "must be an absolute URL without user, query or fragment"
	case u.Scheme == "https" || (u.Scheme == "http" && local):
		return ""
	case u.Scheme == "http":
		return "must be https (http is allowed only when APP_ENV is local or test)"
	}
	return "must be an https URL"
}

// linkBase is the start of every link: the public base URL without a trailing "/", then the path.
func linkBase(base, path string) string { return strings.TrimSuffix(base, "/") + path }

func quote(s string) string { return "\"" + s + "\"" }
