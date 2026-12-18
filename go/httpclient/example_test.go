package httpclient_test

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"time"

	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/httpclient/httpclienttest"
)

// Carrier is what the shipping-carrier service answers.
type Carrier struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

// carrierService builds an engine on the in-memory fake and one service on it; a real application
// uses NewEngine() and a real base URL.
func carrierService(fake *httpclienttest.Fake, opts ...httpclient.ServiceOption) (*httpclient.Service, error) {
	engine, err := httpclient.NewEngine(httpclient.WithTransport(fake), httpclient.WithSleep(func(context.Context, time.Duration) error { return nil }))
	if err != nil {
		return nil, err
	}
	base, _ := url.Parse("https://carrier.acme.example/v1")
	return engine.Service("carrier", base, opts...)
}

// An Engine owns the connection pools every Service shares; make one per application, give each
// consumed service its base URL and options, and Close the engine at shutdown.
func ExampleNewEngine() {
	engine, err := httpclient.NewEngine(httpclient.MaxConnectionsPerHost(50))
	if err != nil {
		panic(err)
	}
	defer engine.Close()
	base, _ := url.Parse("https://carrier.acme.example/v1")
	carrier, err := engine.Service("carrier", base,
		httpclient.Retry(httpclient.DefaultRetry()),
		httpclient.RequestTimeout(10*time.Second),
		httpclient.WithAuth(httpclient.Bearer(httpclient.Static("token"))))
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(carrier.Name(), err)
	// Output: carrier <nil>
}

// ReceiveJSON sends a request and decodes a 2xx JSON body into a type; any other status is an
// *Error with the status and the error envelope's code. Placeholders in the path are filled with
// PathParam, percent-encoded as one segment.
func ExampleReceiveJSON() {
	fake := httpclienttest.New().OnJSON("GET", "*/shipments/*", 200, Carrier{ID: "s-1", Status: "IN_TRANSIT"})
	carrier, _ := carrierService(fake)
	got, err := httpclient.ReceiveJSON[Carrier](context.Background(),
		carrier.Get("/shipments/{id}").PathParam("id", "s-1").Query("expand", "events"))
	fmt.Println(got.Status, err)
	// Output: IN_TRANSIT <nil>
}

// Send returns an error only when there is no response; a status, even 500, is data. Check it
// with IsSuccess and read the body with JSON, Text or Bytes.
func ExampleRequest_Send() {
	fake := httpclienttest.New().OnJSON("POST", "*/shipments", 201, Carrier{ID: "s-2", Status: "BOOKED"})
	carrier, _ := carrierService(fake)
	resp, err := carrier.Post("/shipments").
		JSON(map[string]string{"carrier": "dhl"}).
		IdempotencyKey("book-order-1001").
		Send(context.Background())
	if err != nil {
		panic(err)
	}
	var c Carrier
	_ = resp.JSON(&c)
	fmt.Println(resp.Status(), resp.IsSuccess(), c.ID)
	fmt.Println(fake.Recorded()[0].Header("Idempotency-Key"))
	// Output:
	// 201 true s-2
	// book-order-1001
}

// The request builders: Header, Form, Body, Timeout and Retryable adjust one request. A POST is
// retried only with an idempotency key or Retryable(true).
func ExampleRequest_Form() {
	fake := httpclienttest.New().OnStatus("POST", "*/labels", 204)
	carrier, _ := carrierService(fake)
	resp, err := carrier.Request("POST", "/labels").
		Form("shipment", "s-1", "format", "pdf").
		Header("X-Trace", "t-1").
		Timeout(5 * time.Second).
		Retryable(true).
		Send(context.Background())
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(resp.Status(), string(fake.Recorded()[0].Body))
	// Output: 204 shipment=s-1&format=pdf
}

// Put, Patch, Delete and Head start requests like Get and Post; Body sends raw bytes.
func ExampleService_Put() {
	fake := httpclienttest.New().OnText("PUT", "*/notes/*", 200, "saved")
	carrier, _ := carrierService(fake)
	resp, err := carrier.Put("/notes/{id}").PathParam("id", "n 1").
		Body([]byte("fragile"), "text/plain").Send(context.Background())
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(resp.Text(), fake.Recorded()[0].Path)
	// Output: saved /v1/notes/n 1
}

// A service is built with options: a retry policy, the timeouts, a default header, the largest
// response kept and an authentication strategy.
func ExampleEngine_Service() {
	engine, _ := httpclient.NewEngine()
	defer engine.Close()
	base, _ := url.Parse("https://carrier.acme.example/v1")
	tokenURL, _ := url.Parse("https://auth.acme.example/oauth/token")
	cc, err := httpclient.NewClientCredentials(tokenURL, "shipping", httpclient.Static("secret"),
		httpclient.Scope("carrier:write"), httpclient.Audience("carrier"), httpclient.Method(httpclient.GrantPost))
	if err != nil {
		panic(err)
	}
	carrier, err := engine.Service("carrier", base,
		httpclient.WithAuth(httpclient.OAuthClientCredentials(cc)),
		httpclient.Retry(httpclient.DefaultRetry().WithMaxAttempts(4).WithBackoff(100*time.Millisecond, 2*time.Second)),
		httpclient.CircuitBreaker(httpclient.DefaultCircuitBreaker()),
		httpclient.ConnectTimeout(2*time.Second), httpclient.RequestTimeout(10*time.Second),
		httpclient.DefaultHeader("X-Client", "acme-shipping"), httpclient.MaxResponseBytes(1<<20))
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(carrier.Name(), err, carrier.Circuit().State() == httpclient.CircuitClosed)
	// Output: carrier <nil> true
}

// Authentication strategies are applied on every attempt: Bearer, Basic, APIKey, and
// BearerRefreshing, which drops a cached token and tries once more on a 401.
func ExampleBearerRefreshing() {
	cached := "old"
	token := func(context.Context) (string, error) { return cached, nil }
	fake := httpclienttest.New().OnSequence("GET", "*/ping", httpclienttest.StatusAnswer(401), httpclienttest.StatusAnswer(200))
	carrier, _ := carrierService(fake, httpclient.WithAuth(httpclient.BearerRefreshing(token, func() { cached = "new" })))
	resp, err := carrier.Get("/ping").Send(context.Background())
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(resp.Status(), fake.Recorded()[1].Header("Authorization"))

	basic, _ := httpclient.Basic("acme", httpclient.Static("pw"))
	key, _ := httpclient.APIKey("X-Api-Key", httpclient.Static("k"))
	_, _, _ = basic, key, httpclient.NoAuth()
	// Output: 200 Bearer new
}

// Retries: an idempotent request is retried on the policy's statuses and on connection failures.
func ExampleRetryPolicy() {
	fake := httpclienttest.New().OnSequence("GET", "*/shipments/*",
		httpclienttest.StatusAnswer(503), httpclienttest.FailConnection(), httpclienttest.JSONAnswer(200, Carrier{ID: "s-1"}))
	carrier, _ := carrierService(fake, httpclient.Retry(httpclient.DefaultRetry()))
	got, err := httpclient.ReceiveJSON[Carrier](context.Background(), carrier.Get("/shipments/{id}").PathParam("id", "s-1"))
	fmt.Println(got.ID, err, len(fake.Recorded()))
	fmt.Println(httpclient.NoRetry().MaxAttempts)
	// Output:
	// s-1 <nil> 3
	// 1
}

// A failure with no response, or a status ReceiveJSON did not expect, is an *Error; test its Kind,
// Status and Code, and ask whether the service is unavailable.
func ExampleError() {
	fake := httpclienttest.New().OnJSON("GET", "*/shipments/*", 404, map[string]string{"error": "SHIPMENT_NOT_FOUND"})
	carrier, _ := carrierService(fake)
	_, err := httpclient.ReceiveJSON[Carrier](context.Background(), carrier.Get("/shipments/{id}").PathParam("id", "x"))
	if he, ok := errors.AsType[*httpclient.Error](err); ok {
		_, unavailable := he.Unavailable()
		fmt.Println(he.Kind == httpclient.KindUnexpectedStatus, he.Status, he.Code, unavailable)
	}
	// Output: true 404 SHIPMENT_NOT_FOUND false
}

// The circuit breaker opens after repeated failures and refuses requests at once with
// KindCircuitOpen; Circuit shows its state to an operator or a test.
func ExampleCircuitBreakerPolicy() {
	policy := httpclient.DefaultCircuitBreaker()
	policy.MinimumAttempts, policy.WindowSize, policy.FailureRateThreshold = 2, 2, 50
	fake := httpclienttest.New().OnStatus("GET", "*/ping", 503)
	carrier, err := carrierService(fake, httpclient.CircuitBreaker(policy))
	if err != nil {
		fmt.Println(err)
		return
	}
	for range 2 {
		_, _ = carrier.Get("/ping").Send(context.Background())
	}
	_, err = carrier.Get("/ping").Send(context.Background())
	var he *httpclient.Error
	fmt.Println(errors.As(err, &he) && he.Kind == httpclient.KindCircuitOpen, carrier.Circuit().State() == httpclient.CircuitOpen)
	carrier.Circuit().Reset()
	fmt.Println(carrier.Circuit().State() == httpclient.CircuitClosed, httpclient.NoCircuitBreaker().Enabled())
	// Output:
	// true true
	// true false
}
