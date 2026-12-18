package locks_test

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/dblock"
	"seroni.logres.io/go/locks/redislock"
	"seroni.logres.io/go/redisfw"
)

// newLock returns a lock over the in-process memory store, which the examples use so that they
// run without infrastructure. A service gets its locks from Build instead.
func newLock() *locks.Lock {
	return locks.New(locks.NewMemoryStore(fw.SystemClock()), locks.WithClock(fw.SystemClock()))
}

// Declare belongs in main with the other module declarations; dblock.Declare adds the
// fw_lock migration when a lock store lives in PostgreSQL.
func ExampleDeclare() {
	app := fw.New("shipping")
	lk := locks.Declare(app)
	dblock.Declare(app)
	_ = lk // handed to Build in the build function
}

// Build makes the lock stores. Which driver backs a store is a fact of the code, not of
// configuration: PostgreSQL, Redis and in-process stores can sit side by side.
func ExampleBuild() {
	var (
		dbs     *database.Databases
		clients *redisfw.Clients
		lk      *locks.Declared
	)
	build := func(ctx context.Context, b *fw.Boot) (*locks.Locks, error) {
		return locks.Build(ctx, b, lk,
			locks.WithStore("main", dblock.Store(dbs)),
			locks.WithStore("shared", redislock.Store(clients, redislock.Prefix("shipping:lock:"))),
			locks.WithStore("local", locks.Memory()),
			locks.DefaultStore("main"))
	}
	_ = build
}

// The default instance and the named ones come from the Locks that Build returned.
func ExampleLocks() {
	lookup := func(all *locks.Locks) { // from Build
		lock, _ := all.Default()
		shared, err := all.Get("shared")
		if err != nil {
			fmt.Println(err)
			return
		}
		fmt.Println(all.Names(), lock != nil, shared != nil)
		if _, err := all.RequireDefault(); err != nil {
			fmt.Println(err)
		}
	}
	_ = lookup
}

// A service key names work that only one replica should do at a time.
func ExampleServiceKey() {
	k, err := locks.ServiceKey("nightly-invoicing")
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(k.Name(), k.Stored(), k.IsZero())
	_, err = locks.ServiceKey("not a valid key!")
	fmt.Println(err != nil)
	fmt.Println(locks.MustServiceKey("nightly-invoicing") == k)
	// Output:
	// nightly-invoicing svc:nightly-invoicing false
	// true
	// true
}

// A client key scopes the lock to one client, so two clients never wait for each other.
func ExampleClientKey() {
	k, err := locks.ClientKey(fw.MustClientID("acme"), "rebuild-ledger")
	if err != nil {
		fmt.Println(err)
		return
	}
	client, ok := k.Client()
	fmt.Println(k, client, ok)
	fmt.Println(locks.MustClientKey(fw.MustClientID("acme"), "rebuild-ledger") == k)
	// Output:
	// client:acme:rebuild-ledger acme true
	// true
}

// FunnelSlotKey is the key of one slot of a funnel (a bounded number of concurrent holders).
func ExampleFunnelSlotKey() {
	slot, err := locks.FunnelSlotKey(locks.MustServiceKey("carrier-api"), 2)
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(slot)
	// Output: svc:carrier-api:slot:2
}

// With is the usual way to use a lock: it acquires, runs the action, keeps the lease
// refreshed while it runs and releases. The lease's fence goes to whatever the work writes to.
func ExampleWith() {
	lock := newLock()
	key := locks.MustServiceKey("nightly-invoicing")
	res, err := locks.With(context.Background(), lock, key, 10*time.Second, time.Second,
		func(ctx context.Context, lease locks.Lease) (int, error) {
			return 42, nil // invoices created, written with lease.Fence()
		})
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(res.Outcome, res.Value)
	// Output: completed 42
}

// With does not wait forever: when another holder keeps the key, the outcome is NotAcquired
// and the action does not run.
func ExampleOutcome() {
	lock := newLock()
	key := locks.MustServiceKey("nightly-invoicing")
	ctx := context.Background()
	held, _ := lock.TryAcquire(ctx, key, time.Minute)
	_ = held
	res, _ := locks.With(ctx, lock, key, 10*time.Second, 0,
		func(ctx context.Context, lease locks.Lease) (string, error) { return "ran", nil })
	switch res.Outcome {
	case locks.Completed:
		fmt.Println("done", res.Value)
	case locks.NotAcquired:
		fmt.Println("someone else is on it")
	case locks.Lost:
		fmt.Println("lost the lock while running")
	}
	// Output: someone else is on it
}

// TryAcquire takes the key once; the result is Acquired or Busy. Release returns the key.
func ExampleLock_TryAcquire() {
	lock := newLock()
	key := locks.MustServiceKey("order-import")
	ctx := context.Background()
	got, err := lock.TryAcquire(ctx, key, 30*time.Second)
	if err != nil {
		fmt.Println(err)
		return
	}
	switch a := got.(type) {
	case locks.Acquired:
		fmt.Println("acquired", a.Lease.Key(), a.Lease.Fence() > 0, a.Lease.Deadline().After(time.Now()))
		released, _ := lock.Release(ctx, a.Lease)
		fmt.Println("released", released)
	case locks.Busy:
		fmt.Println("busy")
	}
	// Output:
	// acquired svc:order-import true true
	// released true
}

// Acquire retries with backoff until the wait has passed, then reports Busy.
func ExampleLock_Acquire() {
	lock := newLock()
	key := locks.MustServiceKey("order-import")
	ctx := context.Background()
	_, _ = lock.TryAcquire(ctx, key, time.Minute) // another holder
	got, err := lock.Acquire(ctx, key, 30*time.Second, 200*time.Millisecond)
	fmt.Println(err, got == locks.Busy{})
	// Output: <nil> true
}

// Refresh extends a held lease; the bool is false when the lease was lost.
func ExampleLock_Refresh() {
	lock := newLock()
	ctx := context.Background()
	got, _ := lock.TryAcquire(ctx, locks.MustServiceKey("order-import"), 30*time.Second)
	lease := got.(locks.Acquired).Lease
	fresh, ok, err := lock.Refresh(ctx, lease, time.Minute)
	fmt.Println(ok, err, fresh.Fence() == lease.Fence())
	// Output: true <nil> true
}

// Release ends a lease; false means it was no longer held.
func ExampleLock_Release() {
	lock := newLock()
	ctx := context.Background()
	got, _ := lock.TryAcquire(ctx, locks.MustServiceKey("order-import"), 30*time.Second)
	lease := got.(locks.Acquired).Lease
	first, _ := lock.Release(ctx, lease)
	again, _ := lock.Release(ctx, lease)
	fmt.Println(first, again)
	// Output: true false
}

// A funnel limits concurrency to a number of slots: here two replicas may call the carrier's
// API at once and a third is turned away.
func ExampleLock_TryAcquireFunnel() {
	lock := newLock()
	ctx := context.Background()
	key := locks.MustServiceKey("carrier-api")
	taken := 0
	for range 3 {
		got, _ := lock.TryAcquireFunnel(ctx, key, 2, time.Minute)
		if _, ok := got.(locks.Acquired); ok {
			taken++
		}
	}
	fmt.Println("slots taken:", taken)
	// Output: slots taken: 2
}

// AcquireFunnel waits for a free slot, up to maxWait.
func ExampleLock_AcquireFunnel() {
	lock := newLock()
	got, err := lock.AcquireFunnel(context.Background(), locks.MustServiceKey("carrier-api"), 4,
		time.Minute, 2*time.Second)
	if err != nil {
		fmt.Println(err)
		return
	}
	_, acquired := got.(locks.Acquired)
	fmt.Println(acquired)
	// Output: true
}

// New returns the lock API over any Store; WithClock must match the memory store's clock and
// WithLogger receives refresh and release failures. Store returns the driver again.
func ExampleNew() {
	clock := fw.SystemClock()
	store := locks.NewMemoryStore(clock)
	lock := locks.New(store, locks.WithClock(clock), locks.WithLogger(nil))
	fmt.Println(lock.Store() == store)
	// Output: true
}

// ErrStoreUnavailable wraps every infrastructure failure, so callers can tell "the lock store
// is down" from "someone else holds the lock".
func ExampleErrStoreUnavailable() {
	lock := newLock()
	_, err := lock.TryAcquire(context.Background(), locks.Key{}, time.Second)
	fmt.Println(errors.Is(err, locks.ErrInvalidArgument), errors.Is(err, locks.ErrStoreUnavailable))
	// Output: true false
}

// NewGate admits a background loop's runs only to the lock holder, so one replica in the
// fleet runs the sweep; ServiceGate does the same with a service key on the default instance.
func ExampleNewGate() {
	start := func(b *fw.Boot, lock *locks.Lock) {
		gate, err := locks.NewGate(lock, locks.MustServiceKey("expiry-sweeper"), 30*time.Second)
		if err != nil {
			return
		}
		b.Loop("expiry-sweeper", background.Options{Interval: time.Minute, Gate: gate},
			func(ctx context.Context, tick background.Tick) error { return nil })
	}
	_ = start
}

// ServiceGate takes the lock named for the service from the default instance.
func ExampleServiceGate() {
	start := func(b *fw.Boot, all *locks.Locks) {
		gate, err := locks.ServiceGate(all, "expiry-sweeper", 30*time.Second)
		if err != nil {
			return
		}
		b.Loop("expiry-sweeper", background.Options{Interval: time.Minute, Gate: gate},
			func(ctx context.Context, tick background.Tick) error { return nil })
	}
	_ = start
}
