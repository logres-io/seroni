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
		app        *fw.App
		b          *fw.Boot
		carrierURL *url.URL // read from the application's own setting
	)
	d := module.Declare(app)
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
	engine, _ := httpclient.NewEngine(httpclient.WithTransport(fake))
	clients, _ := module.Create(engine, nil)
	base, _ := url.Parse("https://carrier.acme.example")
	_, _ = clients.Register("carrier", base)
	carrier, _ := clients.Get("carrier")
	resp, _ := carrier.Get("/ping").Send(context.Background())
	_, missing := clients.Get("billing")
	fmt.Println(clients.Names(), resp.Status(), missing != nil, clients.Unregister("carrier"))
	// Output: [carrier] 200 true true
}

// For returns a registered client that sends the context's correlation id on every request, so a
// call to another service stays on the same trail. Replace swaps a client whose endpoint or
// credentials changed.
func ExampleClients_For() {
	var (
		clients *module.Clients
		cx      fw.Context // the request's context, given to the handler
	)
	carrier, err := clients.For("carrier", cx)
	if err != nil {
		return
	}
	_, _ = carrier.Get("/shipments/{id}").PathParam("id", "s-1").Send(context.Background())
}
