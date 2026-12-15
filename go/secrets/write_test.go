package secrets_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/secrets"
)

var keyRef = secrets.MustParseRef("data-key")

func TestAMemoryStoreIsWrittenThroughTheResolver(t *testing.T) {
	t.Parallel()
	store := secrets.NewMemoryStore()
	r, logs, err := build(t, nil, nil, "", secrets.WithStore("keys", secrets.Memory(store)))
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := r.Writable(keyRef); err != nil || !ok {
		t.Fatalf("writable: %v %v", ok, err)
	}
	if res, err := r.Resolve(t.Context(), acme, keyRef); err != nil || res != (secrets.NotFound{}) {
		t.Fatalf("before: %v %v", res, err)
	}
	if err := r.Put(t.Context(), acme, keyRef, config.NewSecret(value)); err != nil {
		t.Fatal(err)
	}
	got, err := r.Require(t.Context(), acme, keyRef)
	if err != nil || got.Reveal() != value {
		t.Fatalf("after: %v", err)
	}
	// the client comes from the caller: another client has nothing
	if res, err := r.Resolve(t.Context(), globex, keyRef); err != nil || res != (secrets.NotFound{}) {
		t.Fatalf("another client: %v %v", res, err)
	}
	if held, ok := store.Lookup(acme, "data-key"); !ok || held.Reveal() != value {
		t.Fatal("the store does not hold what was put")
	}
	if strings.Contains(logs.String(), value) {
		t.Fatal("a value in the log")
	}
}

func TestPutRefusesWhatCannotBeStored(t *testing.T) {
	t.Parallel()
	store := secrets.NewMemoryStore()
	r, _, err := build(t, map[string]string{"CLIENT_SECRET_ACME__DATA_KEY": value}, nil, "",
		secrets.WithStore("keys", secrets.Memory(store)), secrets.WithStore("env", secrets.Env("CLIENT_SECRET_")),
		secrets.DefaultStore("keys"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	// the env store cannot be written to, through its cache or not
	envRef := secrets.MustParseRef("env:data-key")
	if ok, err := r.Writable(envRef); err != nil || ok {
		t.Fatalf("env writable: %v %v", ok, err)
	}
	if err := r.Put(ctx, acme, envRef, config.NewSecret("other")); !errors.Is(err, secrets.ErrReadOnly) {
		t.Fatalf("env put: %v", err)
	}
	if got, err := r.Require(ctx, acme, envRef); err != nil || got.Reveal() != value {
		t.Fatalf("the env value changed: %v", err)
	}
	if err := r.Put(ctx, acme, keyRef, config.NewSecret("")); err == nil {
		t.Fatal("an empty value was stored")
	}
	if err := r.Put(ctx, fw.ClientID{}, keyRef, config.NewSecret(value)); !errors.Is(err, secrets.ErrInvalidName) {
		t.Fatalf("zero client: %v", err)
	}
	if err := r.Put(ctx, acme, secrets.Ref{}, config.NewSecret(value)); !errors.Is(err, secrets.ErrInvalidName) {
		t.Fatalf("zero ref: %v", err)
	}
	if err := r.Put(ctx, acme, secrets.MustParseRef("nowhere:data-key"), config.NewSecret(value)); !errors.Is(err, secrets.ErrUnknownStore) {
		t.Fatalf("unknown store: %v", err)
	}
	if _, err := r.Writable(secrets.MustParseRef("nowhere:data-key")); !errors.Is(err, secrets.ErrUnknownStore) {
		t.Fatalf("unknown store, writable: %v", err)
	}
	if _, ok := store.Lookup(acme, "data-key"); ok {
		t.Fatal("something was stored")
	}
}

func TestPutDropsTheCachedValueOfThisProcessOnly(t *testing.T) {
	t.Parallel()
	store := secrets.NewMemoryStore()
	clock := fwtest.NewClock(time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC))
	cached := secrets.Memory(store).WithCache(secrets.DefaultCache())
	here, _, err := build(t, nil, clock, "", secrets.WithStore("keys", cached))
	if err != nil {
		t.Fatal(err)
	}
	there, _, err := build(t, nil, clock, "", secrets.WithStore("keys", cached))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	store.Set(acme, "data-key", "first")
	for _, r := range []*secrets.Resolver{here, there} {
		if got, err := r.Require(ctx, acme, keyRef); err != nil || got.Reveal() != "first" {
			t.Fatalf("first: %v", err)
		}
	}
	if err := here.Put(ctx, acme, keyRef, config.NewSecret("second")); err != nil {
		t.Fatal(err)
	}
	if got, _ := here.Require(ctx, acme, keyRef); got.Reveal() != "second" {
		t.Fatal("the writer still serves the old value")
	}
	// the other replica keeps its cached value until the cache lets go of it
	if got, _ := there.Require(ctx, acme, keyRef); got.Reveal() != "first" {
		t.Fatal("the other replica's cache was not used")
	}
	clock.Advance(5*time.Minute + time.Second)
	if got, _ := there.Require(ctx, acme, keyRef); got.Reveal() != "second" {
		t.Fatal("the other replica never saw the new value")
	}
}

func TestTheMemoryStoreIsForLocalAndTestOnly(t *testing.T) {
	t.Parallel()
	_, _, err := build(t, map[string]string{"APP_ENV": "production"}, nil, "", secrets.WithStore("keys", secrets.Memory(secrets.NewMemoryStore())))
	if err == nil || !strings.Contains(err.Error(), "for tests and local development") {
		t.Fatalf("production: %v", err)
	}
	if _, _, err := build(t, nil, nil, "", secrets.WithStore("keys", secrets.Memory(nil))); err == nil {
		t.Fatal("a nil store was accepted")
	}
	// Delete, and a store used directly
	store := secrets.NewMemoryStore()
	store.Set(acme, "data-key", value)
	store.Delete(acme, "data-key")
	if res, err := store.Find(context.Background(), acme, "data-key"); err != nil || res != (secrets.NotFound{}) {
		t.Fatalf("after delete: %v %v", res, err)
	}
	if err := store.Put(context.Background(), acme, "Not A Name", config.NewSecret(value)); !errors.Is(err, secrets.ErrInvalidName) {
		t.Fatalf("bad name: %v", err)
	}
}
