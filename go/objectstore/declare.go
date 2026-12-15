package objectstore

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
)

// ModuleID is the object stores module's id.
const ModuleID = "object-stores"

// StoreFactory makes one store, given the name it has in [WithStore]. Which factory backs a store
// is a fact of the code (config-and-code contract section 2): [Memory], [Folder], s3store.Bucket.
// A store that holds a resource (a file handle, a connection) implements [io.Closer]; [Stores.Close]
// closes it.
type StoreFactory func(ctx context.Context, b *fw.Boot, name string) (Store, error)

// Option configures a driver factory.
type Option func(*options)

type options struct {
	maxBytes     int
	maxStream    int64
	maxStreamSet bool
}

// MaxBytes sets the largest whole value a store accepts (at least 1; default [DefaultMaxBytes]).
func MaxBytes(n int) Option { return func(o *options) { o.maxBytes = n } }

// MaxStreamBytes sets the largest value a streamed write, a write URL or a multipart upload may
// store (at least 1). The default is [DefaultMaxStreamBytes] on the folder driver and the store's
// MaxBytes on the memory driver, which holds every value in memory.
func MaxStreamBytes(n int64) Option {
	return func(o *options) { o.maxStream, o.maxStreamSet = n, true }
}

// resolve applies the options; defaultStream is the stream limit when none is given, 0 meaning the
// store's MaxBytes.
func resolve(opts []Option, defaultStream int64) (options, error) {
	o := options{maxBytes: DefaultMaxBytes}
	for _, f := range opts {
		f(&o)
	}
	if o.maxBytes < 1 {
		return o, fmt.Errorf("MaxBytes must be at least 1, was %d", o.maxBytes)
	}
	switch {
	case o.maxStreamSet && o.maxStream < 1:
		return o, fmt.Errorf("MaxStreamBytes must be at least 1, was %d", o.maxStream)
	case !o.maxStreamSet && defaultStream > 0:
		o.maxStream = defaultStream
	case !o.maxStreamSet:
		o.maxStream = int64(o.maxBytes)
	}
	return o, nil
}

// Memory is the factory of the in-process store: values live in this process only (tests).
func Memory(opts ...Option) StoreFactory {
	return func(_ context.Context, b *fw.Boot, name string) (Store, error) {
		o, err := resolve(opts, 0)
		if err != nil {
			return nil, err
		}
		return &memoryStore{
			name: name, maxBytes: o.maxBytes, maxStream: o.maxStream, clock: b.Clock(),
			values: make(map[string]Object), uploads: make(map[string]*memoryUpload),
		}, nil
	}
}

// Folder is the factory of the folder store: a value is a file under the absolute directory
// (created if missing). Allowed only when APP_ENV is "local" (the default) or "test"; elsewhere
// the store fails to build and start-up fails naming it, because a folder on one machine is not
// shared storage.
func Folder(dir string, opts ...Option) StoreFactory {
	return func(_ context.Context, b *fw.Boot, name string) (Store, error) {
		o, err := resolve(opts, DefaultMaxStreamBytes)
		if err != nil {
			return nil, err
		}
		if !filepath.IsAbs(dir) {
			return nil, fmt.Errorf("directory must be an absolute path, was %s", dir)
		}
		if env := b.Environment(); env != "local" && env != "test" {
			return nil, fmt.Errorf("the folder object store is allowed only when APP_ENV is local or test (it is '%s'): "+
				"a folder on one machine is not shared storage; use s3store.Bucket when deployed", env)
		}
		return openFolder(name, dir, o, b.Clock())
	}
}

// BuildOption names a store or the default one for [Build].
type BuildOption func(*buildConfig)

type buildConfig struct {
	stores   []namedStore
	defaultN string
}

type namedStore struct {
	name    string
	factory StoreFactory
}

// WithStore adds a store named name ([a-z][a-z0-9-]*), made by f. A name given twice is an error
// from [Build]. With exactly one store it is the default; with several, [DefaultStore] must name
// one.
func WithStore(name string, f StoreFactory) BuildOption {
	return func(c *buildConfig) { c.stores = append(c.stores, namedStore{name: name, factory: f}) }
}

// DefaultStore names the default store: required when [Build] is given several stores.
func DefaultStore(name string) BuildOption {
	return func(c *buildConfig) { c.defaultN = name }
}

// Declared is the object stores module's declaration, from [Declare]: its settings.
type Declared struct {
	signingKey      config.Handle[config.Secret]
	publicBaseURL   config.Handle[string]
	signedPath      config.Handle[string]
	uploadMaxAge    config.Handle[time.Duration]
	cleanupInterval config.Handle[time.Duration]
}

// DefaultSignedPath is object-stores.signed-urls.path's default.
const DefaultSignedPath = "/object-stores"

// cleanupLoop is the name of the loop that aborts abandoned multipart uploads.
const cleanupLoop = "object-stores-upload-cleanup"

// Declare declares the object stores module. Which stores exist is code, given to [Build]; the
// settings are those of the signed URLs of the memory and folder drivers
// (object-stores.signed-urls.key, .public-base-url, .path) and of the clean-up of abandoned
// multipart uploads (object-stores.uploads.max-age, .cleanup-interval). It claims the component
// "object-stores", so a misspelt key under it fails start-up.
func Declare(app *fw.App) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent("object-stores")
	return &Declared{
		signingKey: config.Declare(m, config.SecretValue("object-stores.signed-urls.key",
			"The keys that sign the URLs of the memory and folder stores: <kid>:<base64url of 32 to 64 random bytes>, comma-separated, the current key first, then the previous one. Without it each process signs with a random key of its own.")),
		publicBaseURL: config.Declare(m, config.String("object-stores.signed-urls.public-base-url",
			"Where clients reach the application (an absolute URL), for the signed URLs of the memory and folder stores; defaults to auth.public-base-url.")),
		signedPath: config.Declare(m, config.String("object-stores.signed-urls.path",
			"The base path of the signed routes of the memory and folder stores.").WithDefault(DefaultSignedPath)),
		uploadMaxAge: config.Declare(m, config.Duration("object-stores.uploads.max-age",
			"An unfinished multipart upload older than this is aborted (1h to 168h).").
			WithDefault(24*time.Hour).Checked(config.Between(time.Hour, 7*24*time.Hour))),
		cleanupInterval: config.Declare(m, config.Duration("object-stores.uploads.cleanup-interval",
			"How often abandoned multipart uploads are looked for (1m to 24h).").
			WithDefault(time.Hour).Checked(config.Between(time.Minute, 24*time.Hour))),
	}
}

// Stores are the application's object stores, by name.
type Stores struct {
	names  []string
	def    string
	byName map[string]Store

	signer     *urlSigner
	signedPath string
	routed     map[string]bool // the stores whose signed URLs are application routes
}

// Get returns the named store, or an error naming the known stores.
func (s *Stores) Get(name string) (Store, error) {
	if x, ok := s.byName[name]; ok {
		return x, nil
	}
	return nil, fmt.Errorf("no object store named '%s'; known stores: %s", name, listOrNone(s.names))
}

// Default returns the default store, and false when no store is configured.
func (s *Stores) Default() (Store, bool) {
	x, ok := s.byName[s.def]
	return x, ok
}

// RequireDefault returns the default store, or an error when no object store is configured.
func (s *Stores) RequireDefault() (Store, error) {
	x, ok := s.Default()
	if !ok {
		return nil, fmt.Errorf("no default object store is configured")
	}
	return x, nil
}

// Names returns the stores' names in the order they were given.
func (s *Stores) Names() []string { return slices.Clone(s.names) }

// Close closes every store that is an [io.Closer], and returns the failures joined; one failure
// does not stop the rest. [Build] registers it to run at shutdown.
func (s *Stores) Close() error {
	var errs []error
	for _, n := range s.names {
		if c, ok := s.byName[n].(io.Closer); ok {
			if err := c.Close(); err != nil {
				errs = append(errs, fmt.Errorf("closing object store '%s': %w", n, err))
			}
		}
	}
	return errors.Join(errs...)
}

var storeName = regexp.MustCompile(`^[a-z][a-z0-9-]*$`)

// Build makes the stores given in code. Names must be unique and match [a-z][a-z0-9-]*; one
// store is the default, several need [DefaultStore]; no store at all is allowed (an empty
// [Stores]). When any store fails to build, the stores built before it are closed and the error
// names every failed store. The stores are closed at shutdown.
func Build(ctx context.Context, b *fw.Boot, d *Declared, opts ...BuildOption) (*Stores, error) {
	var cfg buildConfig
	for _, o := range opts {
		o(&cfg)
	}
	seen := map[string]bool{}
	out := &Stores{byName: make(map[string]Store), routed: map[string]bool{}, signedPath: DefaultSignedPath}
	for _, st := range cfg.stores {
		if !storeName.MatchString(st.name) {
			return nil, fmt.Errorf("object store name '%s' must match [a-z][a-z0-9-]*", st.name)
		}
		if seen[st.name] {
			return nil, fmt.Errorf("object store '%s' is given twice", st.name)
		}
		if st.factory == nil {
			return nil, fmt.Errorf("object store '%s' has no factory", st.name)
		}
		seen[st.name] = true
		out.names = append(out.names, st.name)
	}
	switch {
	case cfg.defaultN != "":
		if !seen[cfg.defaultN] {
			return nil, fmt.Errorf("default object store '%s' is not one of the stores; known: %s", cfg.defaultN, listOrNone(out.names))
		}
		out.def = cfg.defaultN
	case len(out.names) == 1:
		out.def = out.names[0]
	case len(out.names) > 1:
		return nil, fmt.Errorf("several object stores are given (%s) so objectstore.DefaultStore must name one", strings.Join(out.names, ", "))
	}
	var problems []error
	for _, st := range cfg.stores {
		store, err := st.factory(ctx, b, st.name)
		if err == nil && store == nil {
			err = errors.New("the factory returned no store")
		}
		if err != nil {
			problems = append(problems, fmt.Errorf("object store '%s' failed: %w", st.name, err))
			continue
		}
		out.byName[st.name] = store
	}
	if len(problems) == 0 {
		if err := out.bindSigner(ctx, b, d); err != nil {
			problems = append(problems, err)
		}
	}
	if len(problems) > 0 {
		_ = out.Close() // start-up is failing anyway; the problems are what matters
		return nil, errors.Join(problems...)
	}
	obs, err := newStoreMetrics(b)
	if err != nil {
		_ = out.Close()
		return nil, err
	}
	for _, n := range out.names {
		out.byName[n] = wrapStore(out.byName[n], obs)
	}
	out.cleanUploads(b, d)
	b.OnShutdown(ModuleID, func(context.Context) error { return out.Close() })
	return out, nil
}

// bindSigner makes the application's URL signer from the settings and gives it to every store
// whose signed URLs are application routes. With no such store it does nothing, so an application
// whose stores are all s3 needs none of the settings.
func (s *Stores) bindSigner(ctx context.Context, b *fw.Boot, d *Declared) error {
	var routed []routeSigned
	for _, n := range s.names {
		if r, ok := s.byName[n].(routeSigned); ok {
			routed = append(routed, r)
			s.routed[n] = true
		}
	}
	if len(routed) == 0 {
		return nil
	}
	g := &urlSigner{clock: b.Clock()}
	base := ""
	if d != nil {
		s.signedPath = d.signedPath.Get(b)
		if text, set := d.signingKey.Lookup(b); set && text.Reveal() != "" {
			keys, err := parseSigningKeys(text.Reveal())
			if err != nil {
				return fmt.Errorf("object-stores.signed-urls.key: %w", err)
			}
			g.keys = keys
		}
		if v, set := d.publicBaseURL.Lookup(b); set {
			base = strings.TrimSpace(v)
		}
	}
	if base == "" {
		if v, ok := b.ConfigValue("auth.public-base-url"); ok {
			base, _ = v.(string)
		}
	}
	if !validSignedPath(s.signedPath) {
		return fmt.Errorf("object-stores.signed-urls.path: starts with / and does not end with one, of literal segments: '%s'", s.signedPath)
	}
	if base != "" {
		local := b.Environment() == "local" || b.Environment() == "test"
		if msg := checkBaseURL(base, local); msg != "" {
			return fmt.Errorf("object-stores.signed-urls.public-base-url: %s", msg)
		}
		g.base = strings.TrimSuffix(base, "/") + s.signedPath
	}
	if len(g.keys) == 0 {
		// Owner ruling 2026-12-03 (contract section 13.5): a random key is for one developer's
		// machine. Anywhere else a process that signs must be given the key its fellows have.
		if env := b.Environment(); g.base != "" && env != "local" && env != "test" {
			return fmt.Errorf("object-stores.signed-urls.key: required when APP_ENV is not local or test (it is '%s') and "+
				"a store signs URLs of the application's routes: a process without it would sign with a key no other process has", env)
		}
		k, err := randomSigningKey()
		if err != nil {
			return fmt.Errorf("making a signing key: %w", err)
		}
		g.keys = []signingKey{k}
		b.Logger(ModuleID).InfoContext(ctx, "object-stores.signed-urls.key is not set: this process signs the URLs of its memory and folder stores with a random key of its own, which no other process can verify")
	}
	s.signer = g
	for _, r := range routed {
		r.bindSigner(g)
	}
	return nil
}

var signedPathSegment = regexp.MustCompile(`^(/[A-Za-z0-9][A-Za-z0-9._-]*)+$`)

func validSignedPath(p string) bool { return signedPathSegment.MatchString(p) }

// checkBaseURL says what is wrong with a public base URL, "" when nothing is.
func checkBaseURL(raw string, local bool) string {
	u, err := url.Parse(raw)
	switch {
	case err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "":
		return "must be an absolute URL without user, query or fragment"
	case u.Scheme == "https" || (u.Scheme == "http" && local):
		return ""
	case u.Scheme == "http":
		return "must be https (http is allowed only when APP_ENV is local or test)"
	}
	return "must be an https URL"
}

// cleanUploads registers the loop that aborts abandoned multipart uploads (contract section 16.3)
// when a store wants it.
func (s *Stores) cleanUploads(b *fw.Boot, d *Declared) {
	var cleaned []Multiparter
	var names []string
	for _, n := range s.names {
		st, ok := s.byName[n]
		if !ok || st == nil {
			continue
		}
		inner, _ := unwrapStore(st)
		if m, ok := inner.(Multiparter); ok && m.CleansUploads() {
			cleaned = append(cleaned, m)
			names = append(names, n)
		}
	}
	if len(cleaned) == 0 {
		return
	}
	maxAge, interval := 24*time.Hour, time.Hour
	if d != nil {
		maxAge, interval = d.uploadMaxAge.Get(b), d.cleanupInterval.Get(b)
	}
	clock, log := b.Clock(), b.Logger(ModuleID)
	b.Loop(cleanupLoop, background.Options{Interval: interval, Jitter: interval / 10}, func(ctx context.Context, _ background.Tick) error {
		before := clock.Now().Add(-maxAge)
		var failed []error
		for i, m := range cleaned {
			n, err := m.AbortUploadsBefore(ctx, before)
			if err != nil {
				log.WarnContext(ctx, "abandoned multipart uploads could not be cleaned", slog.String("store", names[i]), slog.String("error", err.Error()))
				failed = append(failed, fmt.Errorf("object store '%s': %w", names[i], err))
			}
			if n > 0 {
				log.InfoContext(ctx, "aborted abandoned multipart uploads", slog.String("store", names[i]), slog.Int("uploads", n))
			}
		}
		return errors.Join(failed...)
	})
}

func listOrNone(names []string) string {
	if len(names) == 0 {
		return "(none)"
	}
	return strings.Join(names, ", ")
}
