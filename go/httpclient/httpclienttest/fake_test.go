package httpclienttest_test

import (
	"net/http"
	"net/url"
	"testing"

	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/httpclient/httpclienttest"
)

func mustURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestFakeStubsSequencesAndStrayProtection(t *testing.T) {
	fake := httpclienttest.New().
		OnSequence("GET", "api.example.test/v1/rates/*",
			httpclienttest.FailConnection(),
			httpclienttest.StatusAnswer(503),
			httpclienttest.JSONAnswer(200, map[string]string{"rate": "18.50"}),
		)

	eng := fake.Engine(t)
	svc, err := eng.Service("rates", mustURL(t, "https://api.example.test/v1"),
		httpclient.Retry(httpclient.DefaultRetry()),
	)
	if err != nil {
		t.Fatal(err)
	}

	resp, err := svc.Get("/rates/{pair}").PathParam("pair", "USD-ZAR").Send(t.Context())
	if err != nil {
		t.Fatalf("expected retry sequence to succeed, got %v", err)
	}
	var got map[string]string
	if err := resp.JSON(&got); err != nil {
		t.Fatalf("decode JSON: %v", err)
	}
	if got["rate"] != "18.50" {
		t.Fatalf("unexpected rate: %v", got)
	}

	fake.AssertSentCount(t, 3)
	fake.AssertSent(t, func(r httpclienttest.RecordedRequest) bool {
		return r.Method == http.MethodGet && r.Path == "/v1/rates/USD-ZAR"
	})
	fake.AssertNotSent(t, func(r httpclienttest.RecordedRequest) bool {
		return r.Path == "/v1/other"
	})

	// Unmatched path is refused by default (no stray requests).
	if _, err := svc.Get("/unmatched").Send(t.Context()); err == nil {
		t.Fatal("expected stray request to fail")
	}
}
