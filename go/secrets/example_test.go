package secrets_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/secrets"
)

// resolverWith starts an application in the test environment and builds the resolver over the
// stores given. A service does this once, in its build function (see ExampleBuild).
func resolverWith(env map[string]string, opts ...secrets.BuildOption) (*secrets.Resolver, func()) {
	dir, _ := os.MkdirTemp("", "secrets-example")
	e := map[string]string{"APP_ENV": "test"}
	maps.Copy(e, env)
	app := fw.New("shipping", fw.WithEnvironment(e), fw.WithConfigDir(dir),
		fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	d := secrets.Declare(app)
	var r *secrets.Resolver
	run, err := app.Start(context.Background(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		r, err = secrets.Build(ctx, b, d, opts...)
		return nil, err
	})
	if err != nil {
		panic(err)
	}
	if r == nil {
		panic("secrets: the application did not build a Resolver")
	}
	return r, func() { _ = run.Shutdown(); _ = os.RemoveAll(dir) }
}

// Declare belongs in main. Stores are code, so it declares no setting.
func ExampleDeclare() {
	app := fw.New("shipping")
	d := secrets.Declare(app)
	_ = d // handed to Build
}

// Build names the stores in code: environment variables for local use, a directory of
// mounted files for a deployment, each with its own cache policy.
func ExampleBuild() {
	var d *secrets.Declared
	build := func(ctx context.Context, b *fw.Boot) (*secrets.Resolver, error) {
		return secrets.Build(ctx, b, d,
			secrets.WithStore("files", secrets.File("/var/run/secrets/clients").WithMaxBytes(4096)),
			secrets.WithStore("env", secrets.Env("CLIENT_SECRET_").WithCache(secrets.NoCache())),
			secrets.DefaultStore("files"))
	}
	_ = build
}

// A reference is "name" for the default store or "store:name"; the client is never part of it.
func ExampleParseRef() {
	ref, err := secrets.ParseRef("files:sftp-password")
	if err != nil {
		fmt.Println(err)
		return
	}
	store, named := ref.Store()
	fmt.Println(ref, store, named, ref.Name())
	_, err = secrets.ParseRef("files:../etc/passwd")
	fmt.Println(err != nil)
	// Output:
	// files:sftp-password files true sftp-password
	// true
}

// NewRef builds a reference from its two parts; MustParseRef is for literals.
func ExampleNewRef() {
	ref, err := secrets.NewRef("", "carrier-api-key")
	if err != nil {
		fmt.Println(err)
		return
	}
	_, named := ref.Store()
	fmt.Println(ref, named, ref == secrets.MustParseRef("carrier-api-key"), ref.IsZero())
	// Output: carrier-api-key false true false
}

// Require is how application code reads a client's credential: it returns a config.Secret whose
// formatting is redacted, and an error wrapping ErrNotFound when there is none.
func ExampleResolver_Require() {
	store := secrets.NewMemoryStore()
	acme := fw.MustClientID("acme")
	store.Set(acme, "sftp-password", "correct horse")
	r, stop := resolverWith(nil, secrets.WithStore("main", secrets.Memory(store)))
	defer stop()

	ctx := context.Background()
	pw, err := r.Require(ctx, acme, secrets.MustParseRef("sftp-password"))
	fmt.Println(pw, err, pw.Reveal())
	_, err = r.Require(ctx, acme, secrets.MustParseRef("missing"))
	fmt.Println(errors.Is(err, secrets.ErrNotFound))
	// Output:
	// Secret[****] <nil> correct horse
	// true
}

// Resolve is Require without the error for "not there": the Result is Found, NotFound or Refused.
func ExampleResolver_Resolve() {
	store := secrets.NewMemoryStore()
	acme := fw.MustClientID("acme")
	store.Set(acme, "carrier-api-key", "k-123")
	r, stop := resolverWith(nil, secrets.WithStore("main", secrets.Memory(store)))
	defer stop()

	for _, name := range []string{"carrier-api-key", "other"} {
		res, err := r.Resolve(context.Background(), acme, secrets.MustParseRef(name))
		if err != nil {
			fmt.Println(err)
			return
		}
		switch v := res.(type) {
		case secrets.Found:
			fmt.Println(name, "found", v.Secret)
		case secrets.NotFound:
			fmt.Println(name, "not found")
		case secrets.Refused:
			fmt.Println(name, "refused:", v.Reason)
		}
	}
	// Output:
	// carrier-api-key found Secret[****]
	// other not found
}

// Put writes a secret through a store that can be written to (the memory store, the platform
// store); Writable says whether a reference's store can. Evict and EvictAll drop cached values.
func ExampleResolver_Put() {
	store := secrets.NewMemoryStore()
	r, stop := resolverWith(nil, secrets.WithStore("main", secrets.Memory(store)))
	defer stop()

	ctx := context.Background()
	acme := fw.MustClientID("acme")
	ref := secrets.MustParseRef("webhook-signing-key")
	writable, _ := r.Writable(ref)
	err := r.Put(ctx, acme, ref, config.NewSecret("whsec-9"))
	_ = r.Evict(acme, ref)
	r.EvictAll()
	got, _ := store.Lookup(acme, "webhook-signing-key")
	fmt.Println(writable, err, got.Reveal(), r.Names())
	// Output: true <nil> whsec-9 [main]
}

// The memory store is seeded with Set and read back with Lookup; it is for tests and local
// development, and Build refuses it outside APP_ENV local or test.
func ExampleMemory() {
	store := secrets.NewMemoryStore()
	acme := fw.MustClientID("acme")
	store.Set(acme, "sftp-password", "pw")
	v, ok := store.Lookup(acme, "sftp-password")
	fmt.Println(v, ok)
	store.Delete(acme, "sftp-password")
	_, ok = store.Lookup(acme, "sftp-password")
	fmt.Println(ok)
	_ = secrets.Memory(store).WithCache(secrets.DefaultCache())
	// Output:
	// Secret[****] true
	// false
}

// Env reads CLIENT_SECRET_<CLIENT>__<NAME> from the application's environment; WithCache sets
// the cache policy.
func ExampleEnv() {
	r, stop := resolverWith(
		map[string]string{"CLIENT_SECRET_ACME_CORP__SFTP_PASSWORD": "from-env"},
		secrets.WithStore("env", secrets.Env("CLIENT_SECRET_").WithCache(secrets.NoCache())))
	defer stop()
	pw, err := r.Require(context.Background(), fw.MustClientID("acme-corp"), secrets.MustParseRef("sftp-password"))
	fmt.Println(pw.Reveal(), err)
	// Output: from-env <nil>
}

// File reads directory/<client>/<name>, the layout of a mounted Kubernetes secret.
func ExampleFile() {
	dir, _ := os.MkdirTemp("", "secret-files")
	defer func() { _ = os.RemoveAll(dir) }()
	_ = os.Mkdir(dir+"/acme", 0o700)
	_ = os.WriteFile(dir+"/acme/sftp-password", []byte("from-file\n"), 0o600)

	r, stop := resolverWith(nil, secrets.WithStore("files", secrets.File(dir).WithMaxBytes(4096).WithCache(secrets.NoCache())))
	defer stop()
	pw, err := r.Require(context.Background(), fw.MustClientID("acme"), secrets.MustParseRef("sftp-password"))
	fmt.Println(pw.Reveal(), err)
	// Output: from-file <nil>
}

// A CachePolicy says how long a found secret is kept; a store failure serves the last value
// for StaleIfError longer.
func ExampleNewCachePolicy() {
	p, err := secrets.NewCachePolicy(time.Minute, 500)
	if err != nil {
		fmt.Println(err)
		return
	}
	p = p.WithStaleIfError(10 * time.Minute)
	fmt.Println(p.TTL, p.MaxEntries, p.StaleIfError, p.Validate())
	fmt.Println(secrets.DefaultCache().TTL, secrets.NoCache().TTL, secrets.DefaultStaleIfError)
	// Output:
	// 1m0s 500 10m0s <nil>
	// 5m0s 0s 5m0s
}

// A store written outside this package gets the framework's cache from Cached, and reports a
// failure to read it with NewStoreError, so the cache can serve a stale value.
func ExampleCached() {
	wrap := func(s secrets.Store, b *fw.Boot) secrets.Store {
		return secrets.Cached(s, secrets.DefaultCache(), b)
	}
	_ = wrap
	var err error = secrets.NewStoreError("vault unreachable")
	var se *secrets.StoreError
	fmt.Println(errors.As(err, &se), err)
	// Output: true vault unreachable
}
