package module_test

import (
	"context"
	"fmt"
	"net/url"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/httpclient/httpclienttest"
	"seroni.logres.io/go/httpclient/module"
)

// Declare runs at declaration time and Build in the module's build function, which makes the
// shared engine (closed at shutdown) and an empty registry. Clients are then registered in code:
// the base URL comes from the application's own declared settings.
func ExampleBuild() {
	var (
		b          *fw.Boot
		carrierURL *url.URL // read from the application's own setting
	)
	d := module.Declare(fw.New("orders"))
	build := func(ctx context.Context) error {
		clients, err := module.Build(ctx, b, d)
		if err != nil {
			return err
		}
		_, err = clients.Register("carrier", carrierURL,
			httpclient.RequestTimeout(10*time.Second),
			httpclient.WithAuth(httpclient.Bearer(httpclient.Static("token"))))
		return err
	}
	_ = build
}

// Create builds a registry outside an application, for a test or a standalone tool; Register adds
// a named client, Get returns it and Unregister removes it.
func ExampleCreate() {
	fake := httpclienttest.New().OnStatus("GET", "*/ping", 200)
	engine, err := httpclient.NewEngine(httpclient.WithTransport(fake))
	if err != nil {
		fmt.Println(err)
		return
	}
	clients, err := module.Create(engine, nil)
	if err != nil {
		fmt.Println(err)
		return
	}
	base, err := url.Parse("https://carrier.acme.example")
	if err != nil {
		fmt.Println(err)
		return
	}
	if _, err := clients.Register("carrier", base); err != nil {
		fmt.Println(err)
		return
	}
	carrier, err := clients.Get("carrier")
	if err != nil {
		fmt.Println(err)
		return
	}
	resp, err := carrier.Get("/ping").Send(context.Background())
	if err != nil {
		fmt.Println(err)
		return
	}
	_, missing := clients.Get("billing")
	fmt.Println(clients.Names(), resp.Status(), missing != nil, clients.Unregister("carrier"))
	// Output: [carrier] 200 true true
}

// For returns a registered client that sends the context's correlation id on every request, so a
// call to another service stays on the same trail. Replace swaps a client whose endpoint or
// credentials changed.
func ExampleClients_For() {
	call := func(ctx context.Context, clients *module.Clients, cx fw.Context) error {
		carrier, err := clients.For("carrier", cx) // cx is the request's context, given to the handler
		if err != nil {
			return err
		}
		_, err = carrier.Get("/shipments/{id}").PathParam("id", "s-1").Send(ctx)
		return err
	}
	_ = call
}
