package protect

import (
	"context"
	crand "crypto/rand"
	"slices"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/secrets"
)

// ModuleID is the module's id. The module has no configuration and no table.
const ModuleID = "protect"

// DefaultKeyName is the name of the per-client secret that holds a client's key ring, in the
// default secret store, unless [KeyRef] names another.
const DefaultKeyName = "data-key"

// Declared is the module's declaration, from [Declare]: the protected fields of the application.
type Declared struct{ fields []Field }

// Declare declares the module with every protected field of the application. A field that is not
// given here cannot be sealed or opened. Declare it before Start; the fields' labels are checked by
// [Build].
func Declare(app *fw.App, fields ...Field) *Declared {
	app.Module(ModuleID)
	return &Declared{fields: slices.Clone(fields)}
}

// Fields returns the labels of the declared fields, in the order given.
func (d *Declared) Fields() []string {
	out := make([]string, 0, len(d.fields))
	for _, f := range d.fields {
		out = append(out, f.Label())
	}
	return out
}

// BuildOption sets what the built module works with.
type BuildOption func(*buildConfig)

type buildConfig struct {
	ref  secrets.Ref
	lock *locks.Lock
}

// KeyRef names the per-client secret that holds a client's key ring (default the name
// [DefaultKeyName] in the default secret store). It is as fixed as a field's label: point it
// elsewhere and every client reads as having no key.
func KeyRef(ref secrets.Ref) BuildOption { return func(c *buildConfig) { c.ref = ref } }

// WithLock gives the lock a client's key is created and destroyed under. It is required when the
// secret store of the key can be written to (the platform driver): two replicas making a client's
// first protected write at once must end with one key, and until the platform offers "create only
// if absent" a fleet-wide lock for the client is what guarantees it (contract section 7). Give a
// lock every replica shares (dblock or redislock), not the memory store, outside tests.
func WithLock(l *locks.Lock) BuildOption { return func(c *buildConfig) { c.lock = l } }

// Build builds the module over the secrets resolver that holds the clients' keys. Every problem is
// returned at once as a *fw.StartupError: a malformed label, two fields with one label, no secrets
// module (a nil resolver, or a resolver without the store the key's reference names), and a secret
// store that can be written to without a lock.
func Build(_ context.Context, b *fw.Boot, d *Declared, resolver *secrets.Resolver, opts ...BuildOption) (*Protector, error) {
	var problems []fw.Problem
	add := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	var cfg buildConfig
	defaultRef, err := secrets.NewRef("", DefaultKeyName)
	if err != nil {
		add("protect", err.Error())
	}
	cfg.ref = defaultRef
	for _, o := range opts {
		o(&cfg)
	}
	p := &Protector{
		resolver: resolver, ref: cfg.ref, lock: cfg.lock, clock: b.Clock(), log: b.Logger(ModuleID),
		fields:    map[string]*fieldSpec{},
		random:    func(buf []byte) error { _, err := crand.Read(buf); return err },
		lockLease: keyLockLease, lockWait: keyLockWait,
	}
	if d == nil {
		add("protect", "protect.Build called with a nil *Declared; call protect.Declare(app, fields...) before Start")
	} else {
		for _, f := range d.fields {
			if msg := fieldProblem(f, p.fields); msg != "" {
				add("field "+f.Label(), msg)
				continue
			}
			p.fields[f.spec.label] = f.spec
		}
	}
	p.writable, problems = checkStore(resolver, cfg, problems)
	if p.ops, err = operationsCounter(b.Metrics()); err != nil {
		add("protect", err.Error())
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	return p, nil
}

// fieldProblem is what is wrong with a field given to Declare, "" for nothing.
func fieldProblem(f Field, seen map[string]*fieldSpec) string {
	if f.spec == nil {
		return "the zero Field: declare a field with protect.NewField"
	}
	if msg := f.spec.problem(); msg != "" {
		return msg
	}
	if _, dup := seen[f.spec.label]; dup {
		return "two protected fields have the label '" + f.spec.label + "'"
	}
	return ""
}

// checkStore reports whether the key's secret store can be written to, and the start-up problems of
// the store and the lock.
func checkStore(resolver *secrets.Resolver, cfg buildConfig, problems []fw.Problem) (bool, []fw.Problem) {
	add := func(msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: "secret " + cfg.ref.String(), Message: msg})
	}
	if cfg.ref.IsZero() {
		add("protect.KeyRef was given the zero Ref")
		return false, problems
	}
	if resolver == nil {
		add("no secrets module: protect.Build needs the secrets.Resolver that holds the clients' keys")
		return false, problems
	}
	if len(lockName(cfg.ref)) > maxLockName {
		add("the store and the name of the key's secret are too long together to name the key's lock")
		return false, problems
	}
	writable, err := resolver.Writable(cfg.ref)
	if err != nil {
		add("no secrets module for the clients' keys: " + err.Error())
		return false, problems
	}
	if writable && cfg.lock == nil {
		add("the secret store of the clients' keys can be written to, so a client's key is created on its first protected write, " +
			"and that needs a lock every replica shares: protect.WithLock(lock)")
	}
	return writable, problems
}

// maxLockName is the longest name a lock key may have (locks contract section 1).
const maxLockName = 200

// lockName is the name of the client-scoped lock a key is created and destroyed under.
func lockName(ref secrets.Ref) string { return "fw-protect:" + ref.String() }

func operationsCounter(reg *metrics.Registry) (*metrics.Counter, error) {
	return reg.Counter("fw_protect_operations_total",
		"Seals, opens and index values of protected fields, by operation and outcome.", "op", "outcome")
}
