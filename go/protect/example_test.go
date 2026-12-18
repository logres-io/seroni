package protect_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/secrets"
)

// customerID is declared once, as a package variable. Its label is bound into every sealed
// text, so it never changes once data is stored; Normalise is how values are compared.
var customerID = protect.NewField("customer.identity-number", protect.Normalise(strings.TrimSpace))

// protector starts an application in the test environment, with the clients' keys in a memory
// secret store, and builds the module. A service does this in its build function.
func exampleProtector() (*protect.Protector, func()) {
	dir, _ := os.MkdirTemp("", "protect-example")
	app := fw.New("shipping", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}),
		fw.WithConfigDir(dir), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	sd := secrets.Declare(app)
	pd := protect.Declare(app, customerID)
	var p *protect.Protector
	run, err := app.Start(context.Background(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		resolver, err := secrets.Build(ctx, b, sd, secrets.WithStore("main", secrets.Memory(secrets.NewMemoryStore())))
		if err != nil {
			return nil, err
		}
		lock := locks.New(locks.NewMemoryStore(b.Clock()), locks.WithClock(b.Clock()))
		p, err = protect.Build(ctx, b, pd, resolver, protect.WithLock(lock))
		return nil, err
	})
	if err != nil {
		panic(err)
	}
	if p == nil {
		panic("protect: the application did not build a Protector")
	}
	return p, func() { _ = run.Shutdown(); _ = os.RemoveAll(dir) }
}

// Declare belongs in main, with every protected field of the application.
func ExampleDeclare() {
	app := fw.New("shipping")
	pd := protect.Declare(app, customerID)
	fmt.Println(pd.Fields())
	// Output: [customer.identity-number]
}

// NewField declares a protected field; the label is its identity.
func ExampleNewField() {
	email := protect.NewField("customer.email", protect.Normalise(strings.ToLower))
	fmt.Println(email.Label(), email.IsZero(), protect.Field{}.IsZero())
	// Output: customer.email false true
}

// Build wires the module over the secrets resolver that holds the clients' keys. WithLock is
// required when the secret store can be written to; KeyRef moves the key ring to another secret.
func ExampleBuild() {
	var (
		pd       *protect.Declared
		resolver *secrets.Resolver
		lock     *locks.Lock
	)
	build := func(ctx context.Context, b *fw.Boot) (*protect.Protector, error) {
		return protect.Build(ctx, b, pd, resolver,
			protect.WithLock(lock),
			protect.KeyRef(secrets.MustParseRef(protect.DefaultKeyName)))
	}
	_ = build
}

// Seal encrypts a value for the client in the Context, ready for a text column; Open reads it
// back. A Value prints as Protected[****], so it cannot reach a log line by accident.
func ExampleProtector_Seal() {
	p, stop := exampleProtector()
	defer stop()
	ctx := context.Background()
	cx := fw.ContextFor(fw.MustClientID("acme"))

	number := protect.NewValue("7001015800085")
	fmt.Println(number)
	sealed, err := p.Seal(ctx, cx, customerID, number)
	if err != nil {
		fmt.Println(err)
		return
	}
	opening, err := p.Open(ctx, cx, customerID, sealed)
	if err != nil {
		fmt.Println(err)
		return
	}
	switch o := opening.(type) {
	case protect.Opened:
		fmt.Println(strings.HasPrefix(sealed, "fwp1."), o.Value.Reveal(), o.Value.Equal(number))
	case protect.Erased:
		fmt.Println("erased")
	}
	// Output:
	// Protected[****]
	// true 7001015800085 true
}

// Index is the equality-index value stored in a column beside the sealed text; SearchValues
// returns the values to look for (one per key of the ring, so a rotation does not break search).
func ExampleProtector_Index() {
	p, stop := exampleProtector()
	defer stop()
	ctx := context.Background()
	cx := fw.ContextFor(fw.MustClientID("acme"))

	stored, err := p.Index(ctx, cx, customerID, protect.NewValue("7001015800085"))
	if err != nil {
		fmt.Println(err)
		return
	}
	wanted, err := p.SearchValues(ctx, cx, customerID, protect.NewValue("  7001015800085 "))
	if err != nil || len(wanted) == 0 {
		fmt.Println("no search values", err)
		return
	}
	fmt.Println(wanted[0] == stored, len(wanted))
	// Output: true 1
}

// Provision creates a client's key ahead of its first protected write, at onboarding.
func ExampleProtector_Provision() {
	p, stop := exampleProtector()
	defer stop()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	first, _ := p.Provision(context.Background(), cx)
	again, _ := p.Provision(context.Background(), cx)
	fmt.Println(first.Created, again.Created, first.KeyID == again.KeyID)
	// Output: true false true
}

// Destroy erases a client: its key is replaced by a marker, every value reads as Erased and no
// new value can be written. Export what must be kept first.
func ExampleProtector_Destroy() {
	p, stop := exampleProtector()
	defer stop()
	ctx := context.Background()
	cx := fw.ContextFor(fw.MustClientID("acme"))

	sealed, _ := p.Seal(ctx, cx, customerID, protect.NewValue("7001015800085"))
	d, err := p.Destroy(ctx, cx)
	fmt.Println(err, d.Already, d.CompleteAfter.Sub(d.At) == protect.ErasureWait)

	opening, _ := p.Open(ctx, cx, customerID, sealed)
	_, erased := opening.(protect.Erased)
	_, err = p.Seal(ctx, cx, customerID, protect.NewValue("x"))
	fmt.Println(erased, errors.Is(err, protect.ErrErased))
	// Output:
	// <nil> false true
	// true true
}

// NeedsReseal tells a rotation sweep which rows were sealed under an older key of the ring.
func ExampleProtector_NeedsReseal() {
	p, stop := exampleProtector()
	defer stop()
	ctx := context.Background()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	sealed, _ := p.Seal(ctx, cx, customerID, protect.NewValue("7001015800085"))
	old, err := p.NeedsReseal(ctx, cx, sealed)
	fmt.Println(old, err)
	// Output: false <nil>
}

// Value wraps a plaintext so that it cannot be printed, logged or serialised.
func ExampleNewValue() {
	v := protect.NewValue("7001015800085")
	fmt.Printf("%v %s %+v\n", v, v, v)
	fmt.Println(v.Equal(protect.NewValue("7001015800085")))
	// Output:
	// Protected[****] Protected[****] Protected[****]
	// true
}
