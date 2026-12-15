package logres_test

import (
	"context"
	"encoding/json/jsontext"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
)

func TestNamedDispatchEndpointsAllowMultipleSubscribersPerEventType(t *testing.T) {
	var (
		mu       sync.Mutex
		received []string
	)
	record := func(who, id string) {
		mu.Lock()
		received = append(received, who+":"+id)
		mu.Unlock()
	}

	r := startRig(t, rigOptions{
		register: func(fc *logres.Platform) error {
			rc := fc.Receivers()
			// Malformed endpoint names are rejected.
			if err := logres.OnDispatchNamed(rc, "BadName", evt, ack); err == nil {
				t.Fatal("expected uppercase endpoint name to fail")
			}
			if err := logres.OnDispatchNamed(rc, "a/b", evt, ack); err == nil {
				t.Fatal("expected slash in endpoint name to fail")
			}
			if err := logres.OnDispatchNamed(rc, "", evt, ack); err == nil {
				t.Fatal("expected empty endpoint name to fail")
			}

			// Default + 3 independent named endpoints ALL listening to the SAME event type.
			if err := logres.OnDispatch(rc, evt, func(_ context.Context, _ fw.Context, d logres.Delivery[invoice]) (logres.DispatchResult, error) {
				record("default", d.Meta.JobID)
				return logres.Ack{}, nil
			}); err != nil {
				return err
			}
			if err := logres.OnDispatchNamed(rc, "notices", evt, func(_ context.Context, _ fw.Context, d logres.Delivery[invoice]) (logres.DispatchResult, error) {
				record("notices", d.Meta.JobID)
				return logres.Ack{}, nil
			}); err != nil {
				return err
			}
			if err := logres.OnDispatchNamed(rc, "registers", "orders:billing:*", func(_ context.Context, _ fw.Context, d logres.Delivery[invoice]) (logres.DispatchResult, error) {
				record("registers", d.Meta.JobID)
				return logres.Defer{Delay: logres.DefaultDefer}, nil
			}); err != nil {
				return err
			}
			if err := rc.OnDispatchRawNamed("haul-link", evt, func(_ context.Context, _ fw.Context, d logres.Delivery[jsontext.Value]) (logres.DispatchResult, error) {
				record("haul-link", d.Meta.JobID)
				return logres.Ack{}, nil
			}); err != nil {
				return err
			}
			// Duplicate pattern on the SAME named endpoint is rejected.
			if err := logres.OnDispatchNamed(rc, "notices", evt, ack); err == nil {
				t.Fatal("expected duplicate pattern on same named endpoint to fail")
			}
			return nil
		},
	})

	for _, tc := range []struct {
		path   string
		jobID  string
		status int
		substr string
	}{
		{"/fc/dispatch", "dj_default", 200, `"ack":true`},
		{"/fc/dispatch/notices", "dj_notices", 200, `"ack":true`},
		{"/fc/dispatch/registers", "dj_registers", 200, `"ack":false`},
		{"/fc/dispatch/haul-link", "dj_haul", 200, `"ack":true`},
		{"/fc/dispatch/unknown", "dj_unknown", 404, ""},
	} {
		body := strings.ReplaceAll(envelope, "dj_0HZXEQ5Y8JY5Z", tc.jobID)
		got := r.post(tc.path, body, dispatchHeaders(body, evt, map[string]string{"X-Dispatch-Job-Id": tc.jobID}))
		if got.status != tc.status {
			t.Fatalf("POST %s -> %d (%s), want %d", tc.path, got.status, got.body, tc.status)
		}
		if tc.substr != "" && !strings.Contains(got.body, tc.substr) {
			t.Fatalf("POST %s body = %s, want %q", tc.path, got.body, tc.substr)
		}
	}

	mu.Lock()
	got := strings.Join(received, ",")
	mu.Unlock()
	want := "default:dj_default,notices:dj_notices,registers:dj_registers,haul-link:dj_haul"
	if got != want {
		t.Fatalf("received = %q, want %q", got, want)
	}
}

func TestNamedOnlyAppReturns404OnDefaultDispatchAndServesNamedRoute(t *testing.T) {
	r := startRig(t, rigOptions{
		register: func(fc *logres.Platform) error {
			return logres.OnDispatchNamed(fc.Receivers(), "pm", evt, ack)
		},
	})

	// Default route is not mounted -> 404 before signature checks.
	if got := r.post("/fc/dispatch", envelope, nil); got.status != 404 {
		t.Fatalf("POST /fc/dispatch -> %d, want 404", got.status)
	}
	// Named route enforces signature and delivers to the named handler.
	if got := r.post("/fc/dispatch/pm", envelope, nil); got.status != 401 {
		t.Fatalf("unsigned POST /fc/dispatch/pm -> %d, want 401", got.status)
	}
	if got := r.post("/fc/dispatch/pm", envelope, dispatchHeaders(envelope, evt, nil)); got.status != 200 {
		t.Fatalf("signed POST /fc/dispatch/pm -> %d (%s), want 200", got.status, got.body)
	}
}
