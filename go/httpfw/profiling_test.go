package httpfw_test

import (
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
)

// The runtime's profiles behind a bearer token (tracing contract section 10).

func TestProfilingIsOffByDefaultAndNeedsItsToken(t *testing.T) {
	off, err := start(t, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if status, _, _ := get(t, off.base+"/debug/pprof/heap"); status != 404 {
		t.Errorf("off by default: %d", status)
	}

	_, err = start(t, map[string]string{"HTTP_PROFILING_ENABLED": "true"}, nil)
	se, ok := err.(*fw.StartupError) //nolint:errorlint // the start-up error is returned as it is
	if !ok || len(se.Problems) != 1 || se.Problems[0].Key != "http.profiling.bearer-token" {
		t.Fatalf("enabled without a token: %v", err)
	}

	on, err := start(t, map[string]string{"HTTP_PROFILING_ENABLED": "true", "HTTP_PROFILING_BEARER_TOKEN": "pr0f"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if status, _, body := get(t, on.base+"/debug/pprof/heap"); status != 401 || !strings.Contains(body, "UNAUTHENTICATED") {
		t.Errorf("without a token: %d %s", status, body)
	}
	if status, _, _ := get(t, on.base+"/debug/pprof/heap", "Authorization", "Bearer wrong"); status != 401 {
		t.Errorf("a wrong token: %d", status)
	}
	for _, name := range []string{"heap", "goroutine", "allocs"} {
		status, h, body := get(t, on.base+"/debug/pprof/"+name, "Authorization", "Bearer pr0f")
		if status != 200 || h.Get("Content-Type") != "application/octet-stream" || len(body) == 0 {
			t.Errorf("%s: %d %q, %d bytes", name, status, h.Get("Content-Type"), len(body))
		}
	}
	if status, _, body := get(t, on.base+"/debug/pprof/profile?seconds=1", "Authorization", "Bearer pr0f"); status != 200 || len(body) == 0 {
		t.Errorf("a CPU profile: %d, %d bytes", status, len(body))
	}
	if status, _, _ := get(t, on.base+"/debug/pprof/profile?seconds=600", "Authorization", "Bearer pr0f"); status != 400 {
		t.Errorf("ten minutes of CPU profile: %d, want it refused", status)
	}
	if status, _, _ := get(t, on.base+"/debug/pprof/nosuch", "Authorization", "Bearer pr0f"); status != 404 {
		t.Errorf("an unknown profile: %d", status)
	}
}
