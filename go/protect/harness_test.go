package protect_test

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"maps"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/secrets"
)

// The protected fields of the tests' application: declared once, as package-level values.
var (
	IdentityNumber = protect.NewField("customer.identity-number", protect.Normalise(strings.TrimSpace))
	Email          = protect.NewField("customer.email", protect.Normalise(func(v string) string {
		return strings.ToLower(strings.TrimSpace(v))
	}))
	Name = protect.NewField("customer.name")
)

var (
	acme   = fw.MustClientID("acme")
	globex = fw.MustClientID("globex")
)

// keyName is the secret a client's key ring lies in.
const keyName = protect.DefaultKeyName

// The test keys of conformance/protect: obviously not random, never configured anywhere real.
const (
	testKey1 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" // 0x00 to 0x1f
	testKey0 = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8" // 0x20 to 0x3f
	testKey2 = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8" // 0x40 to 0x5f
)

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// keyStore is the secret store of the tests: the memory store, counting its calls, failing or
// refusing on request.
type keyStore struct {
	*secrets.MemoryStore
	finds, puts atomic.Int64
	failFind    atomic.Bool
	failPut     atomic.Bool
	refuse      atomic.Bool
}

func newKeyStore() *keyStore { return &keyStore{MemoryStore: secrets.NewMemoryStore()} }

func (k *keyStore) Find(ctx context.Context, client fw.ClientID, name string) (secrets.Result, error) {
	k.finds.Add(1)
	if k.failFind.Load() {
		return nil, secrets.NewStoreError("secret store 'keys' (test): could not be read")
	}
	if k.refuse.Load() {
		return secrets.Refused{Reason: "the platform property is not a secret"}, nil
	}
	return k.MemoryStore.Find(ctx, client, name)
}

func (k *keyStore) Put(ctx context.Context, client fw.ClientID, name string, value config.Secret) error {
	k.puts.Add(1)
	if k.failPut.Load() {
		return secrets.NewStoreError("secret store 'keys' (test): could not be written")
	}
	return k.MemoryStore.Put(ctx, client, name, value)
}

// ring returns what the store holds for a client, "" for nothing.
func (k *keyStore) ring(client fw.ClientID) string {
	s, ok := k.Lookup(client, keyName)
	if !ok {
		return ""
	}
	return s.Reveal()
}

// keyStoreFactory puts the framework's cache in front of a keyStore, as a driver does.
type keyStoreFactory struct {
	store *keyStore
	cache secrets.CachePolicy
}

func (f keyStoreFactory) Create(_ context.Context, _ string, b *fw.Boot) (secrets.Store, error) {
	return secrets.Cached(f.store, f.cache, b), nil
}

// lockStore is the fleet's lock store: the memory store, failing on request.
type lockStore struct {
	*locks.MemoryStore
	fail atomic.Bool
}

func (l *lockStore) TryAcquire(ctx context.Context, key, owner string, leaseMillis int64) (int64, bool, error) {
	if l.fail.Load() {
		return 0, false, locks.ErrStoreUnavailable
	}
	return l.MemoryStore.TryAcquire(ctx, key, owner, leaseMillis)
}

// fleet is what the replicas of one service share: the secret store, the lock store and the time.
type fleet struct {
	keys  *keyStore
	locks *lockStore
	clock *fwtest.Clock
}

func newFleet() *fleet {
	clock := fwtest.NewClock(time.Date(2026, 12, 3, 10, 15, 30, 250_000_000, time.UTC))
	return &fleet{keys: newKeyStore(), locks: &lockStore{MemoryStore: locks.NewMemoryStore(clock)}, clock: clock}
}

// replica is one running application with the module built.
type replica struct {
	t        *testing.T
	p        *protect.Protector
	resolver *secrets.Resolver
	lock     *locks.Lock
	metrics  *metrics.Registry
	logs     *syncBuffer
}

// setup is how a replica is built; the zero value is a replica over the fleet's stores, without a
// secret cache.
type setup struct {
	env     map[string]string
	fields  []protect.Field
	store   secrets.StoreFactory // default: the fleet's key store without a cache
	cache   *secrets.CachePolicy
	noLock  bool
	options []protect.BuildOption
}

// start builds a replica, or returns the start-up error.
func (f *fleet) start(t *testing.T, s setup) (*replica, error) {
	t.Helper()
	env := map[string]string{"APP_ENV": "test"}
	maps.Copy(env, s.env)
	r := &replica{t: t, logs: &syncBuffer{}}
	app := fw.New("customers", fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard),
		fw.WithClock(f.clock), fw.WithLogger(slog.New(slog.NewTextHandler(r.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))))
	fields := s.fields
	if fields == nil {
		fields = []protect.Field{IdentityNumber, Email, Name}
	}
	store := s.store
	if store == nil {
		cache := secrets.NoCache()
		if s.cache != nil {
			cache = *s.cache
		}
		store = keyStoreFactory{store: f.keys, cache: cache}
	}

	sd := secrets.Declare(app)
	ld := locks.Declare(app)
	pd := protect.Declare(app, fields...)
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		resolver, err := secrets.Build(ctx, b, sd, secrets.WithStore("keys", store))
		if err != nil {
			return nil, err
		}
		all, err := locks.Build(ctx, b, ld, locks.WithStore("main", func(context.Context, *fw.Boot) (locks.Store, error) {
			return f.locks, nil
		}))
		if err != nil {
			return nil, err
		}
		lock, _ := all.Default()
		opts := s.options
		if !s.noLock {
			opts = append([]protect.BuildOption{protect.WithLock(lock)}, opts...)
		}
		p, err := protect.Build(ctx, b, pd, resolver, opts...)
		if err != nil {
			return nil, err
		}
		r.p, r.resolver, r.lock, r.metrics = p, resolver, lock, b.Metrics()
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return r, nil
}

func (f *fleet) replica(t *testing.T, s setup) *replica {
	t.Helper()
	r, err := f.start(t, s)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// one is a fleet of one replica, for the tests that need no more.
func one(t *testing.T) (*fleet, *replica) {
	t.Helper()
	f := newFleet()
	return f, f.replica(t, setup{})
}

func (r *replica) seal(client fw.ClientID, f protect.Field, plaintext string) string {
	r.t.Helper()
	sealed, err := r.p.Seal(r.t.Context(), fw.ContextFor(client), f, protect.NewValue(plaintext))
	if err != nil {
		r.t.Fatalf("seal: %v", err)
	}
	return sealed
}

// open returns "opened:<plaintext>", "erased", or the error.
func (r *replica) open(client fw.ClientID, f protect.Field, sealed string) (string, error) {
	r.t.Helper()
	opening, err := r.p.Open(r.t.Context(), fw.ContextFor(client), f, sealed)
	if err != nil {
		if opening != nil {
			r.t.Fatalf("an opening beside an error: %v", err)
		}
		return "", err
	}
	switch o := opening.(type) {
	case protect.Opened:
		return "opened:" + o.Value.Reveal(), nil
	case protect.Erased:
		return "erased", nil
	}
	r.t.Fatalf("an unknown opening %T", opening)
	return "", nil
}

func (r *replica) mustOpen(client fw.ClientID, f protect.Field, sealed, want string) {
	r.t.Helper()
	got, err := r.open(client, f, sealed)
	if err != nil || got != want {
		r.t.Fatalf("open: got %q %v, want %q", got, err, want)
	}
}

// count returns fw_protect_operations_total{op,outcome}.
func (r *replica) count(op, outcome string) float64 {
	for _, fam := range r.metrics.Snapshot().Families {
		if fam.Name != "fw_protect_operations_total" {
			continue
		}
		for _, s := range fam.Samples {
			if len(s.LabelValues) == 2 && s.LabelValues[0] == op && s.LabelValues[1] == outcome {
				return s.Value
			}
		}
	}
	return 0
}

// noLeak fails when the replica's log holds any of the texts: a plaintext, a key, a sealed text.
func (r *replica) noLeak(texts ...string) {
	r.t.Helper()
	logs := r.logs.String()
	for _, text := range texts {
		if text != "" && strings.Contains(logs, text) {
			r.t.Fatalf("the log holds %q", text)
		}
	}
}
