package httpclienttest_test

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"testing"
	"time"

	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/httpclient/httpclienttest"
)

type Rate struct {
	Cents int64 `json:"cents"`
}

// A Fake is the transport of an Engine in a test: stub the requests the code under test makes,
// run it, then assert on what was sent. A request that matches no stub fails with ErrStrayRequest,
// so a test never reaches the network.
func ExampleFake() {
	fake := httpclienttest.New().
		OnJSON("GET", "*/rates/*", 200, Rate{Cents: 1250}).
		OnStatus("DELETE", "*/quotes/*", 204)

	engine, _ := httpclient.NewEngine(httpclient.WithTransport(fake))
	base, _ := url.Parse("https://carrier.acme.example")
	carrier, _ := engine.Service("carrier", base)

	rate, _ := httpclient.ReceiveJSON[Rate](context.Background(), carrier.Get("/rates/{zone}").PathParam("zone", "eu"))
	_, err := carrier.Get("/unknown").Send(context.Background())
	fmt.Println(rate.Cents, errors.Is(err, httpclienttest.ErrStrayRequest))
	// Output: 1250 true
}

// Fake.Engine returns an Engine already wired to the fake, with instant retry waits; the Assert
// methods take the *testing.T of the test.
func ExampleFake_Engine() {
	test := func(t testing.TB) { // the body of a test, given its *testing.T
		fake := httpclienttest.New().OnText("POST", "*/notify", 202, "queued")
		engine := fake.Engine(t)
		base, _ := url.Parse("https://carrier.acme.example")
		carrier, _ := engine.Service("carrier", base)
		_, _ = carrier.Post("/notify").JSON(map[string]string{"shipment": "s-1"}).Send(context.Background())

		fake.AssertSentCount(t, 1)
		fake.AssertSent(t, func(r httpclienttest.RecordedRequest) bool { return r.Method == "POST" && r.Path == "/notify" })
		fake.AssertNotSent(t, func(r httpclienttest.RecordedRequest) bool { return r.Method == "DELETE" })
	}
	_ = test
}

// OnSequence serves answers in order, to test retries and the circuit breaker; FailConnection
// simulates a connection that cannot be made.
func ExampleFake_OnSequence() {
	fake := httpclienttest.New().OnSequence("GET", "*/rates/*",
		httpclienttest.FailConnection(),
		httpclienttest.TextAnswer(503, "busy"),
		httpclienttest.JSONAnswer(200, Rate{Cents: 900}),
		httpclienttest.StatusAnswer(200))
	engine, _ := httpclient.NewEngine(httpclient.WithTransport(fake),
		httpclient.WithSleep(func(context.Context, time.Duration) error { return nil }))
	base, _ := url.Parse("https://carrier.acme.example")
	carrier, _ := engine.Service("carrier", base, httpclient.Retry(httpclient.DefaultRetry()))
	rate, err := httpclient.ReceiveJSON[Rate](context.Background(), carrier.Get("/rates/eu"))
	fmt.Println(rate.Cents, err, len(fake.Recorded()))
	// Output: 900 <nil> 3
}

// On takes a handler that builds the answer from the recorded request; AllowUnmatched lets
// requests with no stub succeed instead of failing.
func ExampleFake_On() {
	fake := httpclienttest.New().AllowUnmatched(200).
		On("GET", "*/echo", func(r httpclienttest.RecordedRequest) httpclienttest.Answer {
			return httpclienttest.TextAnswer(200, r.Query.Get("q"))
		})
	engine, _ := httpclient.NewEngine(httpclient.WithTransport(fake))
	base, _ := url.Parse("https://carrier.acme.example")
	carrier, _ := engine.Service("carrier", base)
	resp, err := carrier.Get("/echo").Query("q", "hello").Send(context.Background())
	if err != nil {
		fmt.Println(err)
		return
	}
	other, err := carrier.Get("/other").Send(context.Background())
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(resp.Text(), other.Status())
	// Output: hello 200
}
