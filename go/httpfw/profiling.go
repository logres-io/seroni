package httpfw

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"runtime/pprof"
	rtrace "runtime/trace"
	"strconv"
	"strings"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/trace"
)

// profilingPath is where the runtime's profiles are served with http.profiling.enabled.
const profilingPath = "/debug/pprof"

// namedProfiles are the runtime profiles served as they stand; profile (CPU) and trace are taken
// over a number of seconds.
var namedProfiles = []string{"allocs", "block", "goroutine", "heap", "mutex", "threadcreate"}

// mountProfiling adds GET /debug/pprof/{profile} for each runtime profile, GET
// /debug/pprof/profile (a CPU profile over ?seconds=, 1 to 60, default 30) and GET
// /debug/pprof/trace (an execution trace over ?seconds=, 1 to 30, default 1), each behind the
// bearer token (tracing contract section 10). The profiles are read from runtime/pprof directly:
// net/http/pprof is not imported, so nothing is registered on http.DefaultServeMux.
func mountProfiling(own *Routes, token config.Secret) {
	expected := sha256.Sum256([]byte(token.Reveal()))
	guarded := func(serve func(w http.ResponseWriter, r *http.Request) error) HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) error {
			if !bearerIs(r, expected) {
				return NewError(http.StatusUnauthorized, "UNAUTHENTICATED", "a bearer token is required")
			}
			trace.SpanFromContext(r.Context()).Stream() // long by design: not slow work
			return serve(w, r)
		}
	}
	for _, name := range namedProfiles {
		own.Handle("GET "+profilingPath+"/"+name, guarded(func(w http.ResponseWriter, _ *http.Request) error {
			p := pprof.Lookup(name)
			if p == nil {
				return NotFound("no such profile")
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			return p.WriteTo(w, 0)
		}))
	}
	own.Handle("GET "+profilingPath+"/profile", guarded(func(w http.ResponseWriter, r *http.Request) error {
		d, err := profileSeconds(r, 30, 60)
		if err != nil {
			return err
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		if err := pprof.StartCPUProfile(w); err != nil {
			return NewError(http.StatusConflict, "PROFILE_RUNNING", "a CPU profile is already being taken")
		}
		defer pprof.StopCPUProfile()
		wait(r.Context(), d)
		return nil
	}))
	own.Handle("GET "+profilingPath+"/trace", guarded(func(w http.ResponseWriter, r *http.Request) error {
		d, err := profileSeconds(r, 1, 30)
		if err != nil {
			return err
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		if err := rtrace.Start(w); err != nil {
			return NewError(http.StatusConflict, "TRACE_RUNNING", "an execution trace is already being taken")
		}
		defer rtrace.Stop()
		wait(r.Context(), d)
		return nil
	}))
}

func profileSeconds(r *http.Request, def, limit int) (time.Duration, error) {
	raw := r.URL.Query().Get("seconds")
	if raw == "" {
		return time.Duration(def) * time.Second, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || n > limit {
		return 0, Validation("seconds must be a whole number from 1 to " + strconv.Itoa(limit))
	}
	return time.Duration(n) * time.Second, nil
}

// wait blocks for d or until the caller goes away.
func wait(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
	case <-ctx.Done():
	}
}

// bearerIs reports whether the request presents exactly one "Authorization: Bearer <token>" whose
// token has the expected SHA-256 digest, compared in constant time (the metrics endpoint's rule).
func bearerIs(r *http.Request, expected [sha256.Size]byte) bool {
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		return false
	}
	const prefix = "Bearer "
	v := values[0]
	if len(v) < len(prefix) || !strings.EqualFold(v[:len(prefix)], prefix) {
		return false
	}
	got := sha256.Sum256([]byte(v[len(prefix):]))
	return subtle.ConstantTimeCompare(got[:], expected[:]) == 1
}
