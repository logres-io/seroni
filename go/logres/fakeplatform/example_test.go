package fakeplatform_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"time"

	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
)

var signAt = time.Date(2026, 10, 9, 12, 0, 0, 0, time.UTC)

// Start runs the fake platform on a loopback port: give its BaseURL to the application as
// flowcatalyst.base-url and the fake's ClientID and ClientSecret as its credentials, then set the
// answers a test needs and read back what the application sent. It is for tests; Close it when done.
func ExampleStart() {
	fp := fakeplatform.Start()
	defer fp.Close()

	fp.RespondGet("/api/applications/orders/roles", http.StatusOK, `[]`)
	fp.RespondTo("POST", "/api/applications/orders/roles/sync", http.StatusOK, `{"created":1,"updated":0,"deleted":0}`)
	fp.RouteMatching("GET", "/api/events/[^/]+", func(r fakeplatform.Recorded) fakeplatform.Reply {
		return fakeplatform.Reply{Status: http.StatusNotFound, Body: `{"error":"NOT_FOUND"}`}
	})

	// start the application against fp.BaseURL() with fakeplatform.ClientID and ClientSecret,
	// run it, then look at what it asked for:
	for _, r := range fp.Requests() {
		fmt.Println(r.Method, r.Path, r.JSON())
	}
	fmt.Println("tokens issued:", fp.TokenRequests())
	fp.Clear()
}

// Platform.RespondGet and RespondTo set the answer to a request by method and literal path;
// RouteMatching routes a whole family of paths, by regular expression, to a handler that sees the
// recorded request. A fixed answer for the same request wins over a route.
func ExamplePlatform_RouteMatching() {
	fp := fakeplatform.Start()
	defer fp.Close()
	fp.RouteMatching("POST", "/api/scheduled-jobs/instances/[^/]+/complete", func(r fakeplatform.Recorded) fakeplatform.Reply {
		return fakeplatform.Reply{Status: http.StatusNoContent}
	})
}

// Signature is the X-FlowCatalyst-Signature of a body: an HMAC-SHA256 over the timestamp and the
// body, hex-encoded. A test can use it to sign a request by hand.
func ExampleSignature() {
	sig := fakeplatform.Signature("whsec-test-only", "1791547200", `{"id":"job_1"}`)
	fmt.Println(len(sig))
	// Output: 64
}

// Job.Body is what the platform posts for a dispatch job: the envelope, its members sorted.
func ExampleJob_Body() {
	body, err := fakeplatform.Job{
		ID: "job_1", Code: "acme:sales:order:placed", Client: "acme", Attempt: 1,
		Data: `{"orderId":"o-1"}`, ContextData: []fakeplatform.ContextEntry{{Key: "region", Value: "emea"}},
	}.Body(signAt)
	if err != nil {
		panic(err)
	}
	fmt.Println(body)
	// Output: {"attemptNumber":1,"clientCode":"acme","clientId":"clt_acme","contextData":[{"key":"region","value":"emea"}],"data":{"orderId":"o-1"},"id":"job_1","time":"2026-10-09T12:00:00.000Z","type":"acme:sales:order:placed"}
}

// Deliver builds the signed POST {receivers}/dispatch of a job, as the platform sends it. Send it to
// the application's handler (for a test, to its http.Handler through httptest) and look at the
// answer. The signing time must be near the application's clock.
func ExampleDeliver() {
	signing := fakeplatform.Signing{Secret: "whsec-test-only", At: signAt}
	job := fakeplatform.Job{ID: "job_1", Code: "acme:sales:order:placed", Client: "acme", Data: `{"orderId":"o-1"}`}

	req, err := fakeplatform.Deliver(context.Background(), "http://app.test/fc", signing, job)
	if err != nil {
		panic(err)
	}
	b, _ := io.ReadAll(req.Body)
	fmt.Println(req.Method, req.URL)
	fmt.Println(req.Header.Get("X-Event-Type"), req.Header.Get("X-FlowCatalyst-Client"), len(b) > 0)
	// Output:
	// POST http://app.test/fc/dispatch
	// acme:sales:order:placed clt_acme:acme true
}

// DeliverTo builds the same request for a named dispatch endpoint, the one a handler registered
// with OnDispatchNamed listens on.
func ExampleDeliverTo() {
	signing := fakeplatform.Signing{Secret: "whsec-test-only", At: signAt}
	job := fakeplatform.Job{ID: "job_2", Code: "acme:sales:order:placed"}

	req, err := fakeplatform.DeliverTo(context.Background(), "http://app.test/fc", "billing", signing, job)
	if err != nil {
		panic(err)
	}
	fmt.Println(req.URL)
	// Output: http://app.test/fc/dispatch/billing
}

// Fire builds the signed POST {receivers}/scheduled-jobs of a firing, as the platform sends it to a
// scheduled-job receiver.
func ExampleFire() {
	signing := fakeplatform.Signing{Secret: "whsec-test-only", At: signAt}
	firing := fakeplatform.Firing{
		JobCode: "nightly-report", InstanceID: "inst_1", TracksCompletion: true, Payload: `{"scope":"all"}`,
	}
	req, err := fakeplatform.Fire(context.Background(), "http://app.test/fc", signing, firing)
	if err != nil {
		panic(err)
	}
	fmt.Println(req.Method, req.URL)
	// Output: POST http://app.test/fc/scheduled-jobs
}

// Firing.Body is the firing's JSON at a time; defaults (trigger CRON, the job id, the correlation id)
// are filled in.
func ExampleFiring_Body() {
	body, err := fakeplatform.Firing{JobCode: "nightly-report", InstanceID: "inst_1"}.Body(signAt)
	if err != nil {
		panic(err)
	}
	fmt.Println(body)
	// Output: {"concurrent":false,"correlationId":"corr-inst_1","firedAt":"2026-10-09T12:00:00Z","instanceId":"inst_1","jobCode":"nightly-report","jobId":"sj_inst_1","scheduledFor":"2026-10-09T12:00:00Z","tracksCompletion":false,"triggerKind":"CRON"}
}

// JobFromOutbox turns the payload of a DISPATCH_JOB row of the application's outbox into the job the
// platform would deliver, so a test can carry a use case's output straight to a handler.
func ExampleJobFromOutbox() {
	row := `{"id":"job_7","code":"acme:billing:invoice:chase","payload":"{\"invoice\":\"inv-9\"}","clientCode":"acme"}`
	job, err := fakeplatform.JobFromOutbox(row)
	if err != nil {
		panic(err)
	}
	fmt.Println(job.ID, job.Code, job.Client, job.Data)
	// Output: job_7 acme:billing:invoice:chase acme {"invoice":"inv-9"}
}

// JobFromEvent turns the payload of an EVENT row of the outbox into the job a subscription would
// receive; the job id is the platform's, so pick one.
func ExampleJobFromEvent() {
	row := `{"type":"acme:sales:order:placed","data":"{\"orderId\":\"o-1\"}","clientCode":"acme"}`
	job, err := fakeplatform.JobFromEvent("job_8", row)
	if err != nil {
		panic(err)
	}
	fmt.Println(job.ID, job.Code, job.Client)
	// Output: job_8 acme:sales:order:placed acme
}

// MailOutcomeJob is the job the platform delivers to an OnMailOutcomes handler for an outcome; hand
// it to DeliverTo with the endpoint the handler was registered on.
func ExampleMailOutcomeJob() {
	outcome := logres.MailBounced{
		MailDelivery: logres.MailDelivery{MessageID: "m1", Type: "acme:invoice", Recipient: "a@example.test"},
		Permanent:    true,
	}
	job, err := fakeplatform.MailOutcomeJob("job_9", "acme", outcome)
	if err != nil {
		panic(err)
	}
	fmt.Println(job.Code, job.Client)
	// Output: platform:mail:delivery:bounced acme
}

// Platform.ClientLifecycle serves the client-lifecycle routes of an application from the fake, and
// the returned Lifecycle holds what a test sets: a client's state, an offboarding to cancel. Claims
// and Reports show what the application did.
func ExamplePlatform_ClientLifecycle() {
	fp := fakeplatform.Start()
	defer fp.Close()
	lc := fp.ClientLifecycle("orders", time.Now)
	lc.Set(fakeplatform.ClientState{ClientID: "clt_acme", Identifier: "acme", Status: "ACTIVE", Enabled: true, Revision: 1})
	// ... run the application, then:
	fmt.Println(lc.Claims(), len(lc.Reports()))
}

// NewLifecycle makes the client-lifecycle routes for a stand-in of one's own; Serve answers a request
// to them. AnnouncementJob is the announcement the platform delivers when a client's state changed.
func ExampleNewLifecycle() {
	lc := fakeplatform.NewLifecycle("orders", func() time.Time { return signAt })
	lc.Set(fakeplatform.ClientState{ClientID: "clt_acme", Identifier: "acme", Status: "ACTIVE", Enabled: true, Revision: 1})

	reply, ok := lc.Serve("GET", "/api/applications/orders/client-states/clt_acme", "")
	fmt.Println(ok, reply.Status)
	lc.Remove("clt_acme")
	reply, _ = lc.Serve("GET", "/api/applications/orders/client-states/clt_acme", "")
	fmt.Println(reply.Status)

	job := fakeplatform.AnnouncementJob("job_10", "clt_acme")
	fmt.Println(job.Code)
	// Output:
	// true 200
	// 404
	// platform:lifecycle:client:changed
}
