package httpclient_test

import (
	"context"
	"net/url"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/trace"
)

// Each attempt of an outgoing call is a CLIENT span whose traceparent the attempt carries (tracing
// contract sections 3 and 6).

// traced runs f inside a root span and returns the root's context and every span of the part.
func traced(t *testing.T, h *harness, f func(ctx context.Context)) (trace.SpanContext, []trace.SpanData) {
	t.Helper()
	var (
		mu    sync.Mutex
		spans []trace.SpanData
	)
	tracer, err := trace.New(trace.Options{
		Now: h.clock.Now, Ratio: 1, IDs: trace.NewSeededIDs([32]byte{6}),
		Sink: func(s []trace.SpanData) { mu.Lock(); defer mu.Unlock(); spans = append(spans, s...) },
	})
	if err != nil {
		t.Fatal(err)
	}
	caller, _ := trace.ParseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
	caller.State = "fw=t1796290200,vendor=a"
	ctx, root := tracer.Root(t.Context(), trace.Server, "GET /checkout", trace.ChildOf(caller, true))
	f(ctx)
	rc := root.Context()
	root.End()
	mu.Lock()
	defer mu.Unlock()
	return rc, spans
}

func clientSpans(spans []trace.SpanData) []trace.SpanData {
	var out []trace.SpanData
	for _, s := range spans {
		if s.Kind == trace.Client {
			out = append(out, s)
		}
	}
	return out
}

func strAttr(s trace.SpanData, key string) string {
	for _, a := range s.Attrs {
		if a.Key == key {
			if a.Type() == trace.TypeInt {
				return itoa(int(a.Int64()))
			}
			return a.Str()
		}
	}
	return ""
}

func TestAnAttemptIsAClientSpanAndCarriesItsTraceparent(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/orders/ord_7", ok(`{"id":"x","lines":2}`))
	root, spans := traced(t, h, func(ctx context.Context) {
		if _, err := h.service().Get("/orders/{id}").PathParam("id", "ord_7").Query("secret", "s3cr3t").Send(ctx); err != nil {
			t.Fatal(err)
		}
	})
	cs := clientSpans(spans)
	if len(cs) != 1 {
		t.Fatalf("%d client spans", len(cs))
	}
	s := cs[0]
	if s.Name != "GET orders" || s.Status != trace.Unset || s.Parent != root.SpanID || s.TraceID != root.TraceID {
		t.Errorf("span %+v", s)
	}
	base, err := url.Parse(h.f.srv.URL)
	if err != nil || base == nil {
		t.Fatal(err)
		return
	}
	for key, want := range map[string]string{
		"http.request.method": "GET", "fw.http.service": "orders", "fw.http.path": "/orders/{id}", "fw.http.attempt": "1",
		"http.response.status_code": "200", "server.address": base.Host,
	} {
		if got := strAttr(s, key); got != want {
			t.Errorf("attribute %s is %q, want %q", key, got, want)
		}
	}
	if got := strAttr(s, "http.request.resend_count"); got != "" {
		t.Errorf("first attempt should not set http.request.resend_count, got %q", got)
	}
	for _, a := range s.Attrs {
		if strings.Contains(a.Str(), "ord_7") || strings.Contains(a.Str(), "s3cr3t") {
			t.Errorf("attribute %s carries the path's value or the query: %q", a.Key, a.Str())
		}
	}
	sent := h.f.requests()[0].header
	if want := "00-" + root.TraceID.String() + "-" + s.SpanID.String() + "-01"; sent.Get("traceparent") != want {
		t.Errorf("the request carried traceparent %q, want the attempt's span %q", sent.Get("traceparent"), want)
	}
	if sent.Get("tracestate") != "vendor=a" {
		t.Errorf("tracestate %q: want the caller's state passed on without the framework's own entry", sent.Get("tracestate"))
	}
}

func TestARetriedCallIsSeveralSiblingSpansAndAServerErrorIsAnError(t *testing.T) {
	h := newHarness(t)
	h.f.onScript("/v1/orders", func(_ recorded, n int) answer {
		if n < 3 {
			return status(503, "busy")
		}
		return ok(`[]`)
	})
	root, spans := traced(t, h, func(ctx context.Context) {
		if _, err := h.service(httpclient.Retry(httpclient.DefaultRetry().WithMaxAttempts(3))).Get("/orders").Send(ctx); err != nil {
			t.Fatal(err)
		}
	})
	cs := clientSpans(spans)
	if len(cs) != 3 {
		t.Fatalf("%d client spans, want one per attempt", len(cs))
	}
	seen := map[string]bool{}
	for i, s := range cs {
		if s.Parent != root.SpanID || strAttr(s, "fw.http.attempt") != itoa(i+1) {
			t.Errorf("attempt %d: parent %s, attempt attribute %q", i+1, s.Parent, strAttr(s, "fw.http.attempt"))
		}
		wantResend := ""
		if i > 0 {
			wantResend = itoa(i)
		}
		if got := strAttr(s, "http.request.resend_count"); got != wantResend {
			t.Errorf("attempt %d: http.request.resend_count = %q, want %q", i+1, got, wantResend)
		}
		if wantError := i < 2; (s.Status == trace.Error) != wantError || (wantError && s.Message != "answered 503") {
			t.Errorf("attempt %d: status %v, message %q", i+1, s.Status, s.Message)
		}
		seen[h.f.requests()[i].header.Get("traceparent")] = true
	}
	if len(seen) != 3 {
		t.Errorf("the attempts carried %d different traceparents, want 3", len(seen))
	}
}

func TestAFailureToConnectSaysItsKindAndNotTheAddress(t *testing.T) {
	h := newHarness(t)
	h.f.srv.Close()
	_, spans := traced(t, h, func(ctx context.Context) {
		_, err := h.service(httpclient.Retry(httpclient.NoRetry())).Get("/orders").Send(ctx)
		if kindOf(err) != httpclient.KindConnect {
			t.Fatalf("error %v", err)
		}
	})
	cs := clientSpans(spans)
	if len(cs) != 1 || cs[0].Status != trace.Error || cs[0].Message != "could not connect" || strings.Contains(cs[0].Message, "127.0.0.1") {
		t.Errorf("spans %+v", cs)
	}
}

func TestWithoutATraceNoTraceparentIsSent(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/orders", ok(`[]`))
	send(t, h.service().Get("/orders"))
	if got := h.f.requests()[0].header.Get("traceparent"); got != "" {
		t.Errorf("traceparent %q without a trace", got)
	}
}
