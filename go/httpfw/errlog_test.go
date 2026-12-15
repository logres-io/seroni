package httpfw_test

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"seroni.logres.io/go/httpfw"
)

// reportedFailure is a 5xx ServiceError that says its maker already logged it, as the use-case
// runner's INTERNAL errors do.
type reportedFailure struct{}

func (reportedFailure) Error() string              { return "INTERNAL EXECUTE: could not be completed" }
func (reportedFailure) Status() int                { return http.StatusInternalServerError }
func (reportedFailure) Code() string               { return "EXECUTE" }
func (reportedFailure) Message() string            { return "The operation could not be completed (EXECUTE)." }
func (reportedFailure) Details() map[string]string { return nil }
func (reportedFailure) Reported() bool             { return true }

// lines returns the log lines that contain every one of the given parts.
func lines(logs string, parts ...string) []string {
	var out []string
next:
	for line := range strings.SplitSeq(logs, "\n") {
		for _, p := range parts {
			if !strings.Contains(line, p) {
				continue next
			}
		}
		out = append(out, line)
	}
	return out
}

func TestAFailedRequestIsLoggedOnceWithWhatFailedAndWhere(t *testing.T) {
	t.Parallel()
	sink := &logSink{}
	rt := httpfw.NewRoutes("t")
	rt.Handle("GET /ok", echoRoute("ok"))
	rt.Handle("POST /orders/{id}/cancel", func(http.ResponseWriter, *http.Request) error {
		return httpfw.NewError(http.StatusConflict, "ORDER_NOT_OPEN", "The order is cancelled and cannot change.")
	})
	rt.Handle("GET /rates", func(http.ResponseWriter, *http.Request) error {
		return fmt.Errorf("loading the rates: %w", errors.New("dial tcp 10.0.0.7:443: connection refused"))
	})
	rt.Handle("GET /platform", func(http.ResponseWriter, *http.Request) error {
		return httpfw.NewError(http.StatusBadGateway, "PLATFORM_ERROR", "the platform refused or could not be reached")
	})
	rt.Handle("GET /usecase", func(http.ResponseWriter, *http.Request) error { return reportedFailure{} })
	d := compile(t, []httpfw.Option{httpfw.WithLogger(sink.logger())}, rt)

	if r := do(d, "GET", "/ok", ""); r.status != 200 {
		t.Fatalf("ok: %d", r.status)
	}
	if r := do(d, "POST", "/orders/ord_1/cancel?token=secret", "{}", "Content-Type", "application/json"); r.status != 409 {
		t.Fatalf("an expected outcome: %d %s", r.status, r.body)
	}
	if r := do(d, "GET", "/rates", ""); r.status != 500 || r.body != `{"error":"INTERNAL","message":"internal error"}` {
		t.Fatalf("a plain error: %d %s", r.status, r.body)
	}
	if r := do(d, "GET", "/platform", ""); r.status != 502 {
		t.Fatalf("a 5xx ServiceError: %d %s", r.status, r.body)
	}
	if r := do(d, "GET", "/usecase", ""); r.status != 500 {
		t.Fatalf("a reported failure: %d %s", r.status, r.body)
	}
	logs := sink.String()

	t.Run("a request that succeeded has no error fields", func(t *testing.T) {
		got := lines(logs, "msg=request", "route=/ok")
		if len(got) != 1 || strings.Contains(got[0], "error_") {
			t.Fatalf("access line of a success: %v", got)
		}
	})

	t.Run("an expected outcome is on the access line only", func(t *testing.T) {
		got := lines(logs, "msg=request", "status=409")
		if len(got) != 1 {
			t.Fatalf("access lines for the 409: %v\n%s", got, logs)
		}
		for _, want := range []string{"error_code=ORDER_NOT_OPEN", "error_origin=", "errlog_test.go:"} {
			if !strings.Contains(got[0], want) {
				t.Errorf("the access line lacks %s: %s", want, got[0])
			}
		}
		if n := len(lines(logs, "ORDER_NOT_OPEN", "level=ERROR")); n != 0 {
			t.Errorf("an expected outcome is not an ERROR (%d lines)", n)
		}
		if strings.Contains(logs, "secret") || strings.Contains(logs, "ord_1") {
			t.Errorf("neither the query nor the path is logged:\n%s", logs)
		}
	})

	t.Run("a plain error is an ERROR with its type beneath the context", func(t *testing.T) {
		got := lines(logs, `msg="unhandled error"`)
		if len(got) != 1 {
			t.Fatalf("unhandled error lines: %v", got)
		}
		for _, want := range []string{
			"level=ERROR", "correlation_id=", "method=GET", "route=/rates",
			`error="loading the rates: dial tcp 10.0.0.7:443: connection refused"`, "error_type=*errors.errorString",
		} {
			if !strings.Contains(got[0], want) {
				t.Errorf("the line lacks %s: %s", want, got[0])
			}
		}
		if access := lines(logs, "msg=request", "route=/rates"); len(access) != 1 || !strings.Contains(access[0], "error_code=INTERNAL") {
			t.Errorf("the access line names INTERNAL: %v", access)
		}
	})

	t.Run("a 5xx nobody logged is logged here", func(t *testing.T) {
		got := lines(logs, `msg="request failed"`)
		if len(got) != 1 {
			t.Fatalf("request failed lines: %v", got)
		}
		for _, want := range []string{"level=ERROR", "route=/platform", "error_code=PLATFORM_ERROR", "error_type=*httpfw.Error", "error_origin="} {
			if !strings.Contains(got[0], want) {
				t.Errorf("the line lacks %s: %s", want, got[0])
			}
		}
	})

	t.Run("a 5xx its maker logged is not logged again", func(t *testing.T) {
		if got := lines(logs, "level=ERROR", "route=/usecase"); len(got) != 0 {
			t.Fatalf("logged again: %v", got)
		}
		if access := lines(logs, "msg=request", "route=/usecase"); len(access) != 1 || !strings.Contains(access[0], "error_code=EXECUTE") {
			t.Errorf("the access line names the code: %v", access)
		}
	})
}

func TestAnHTTPErrorSaysWhereItWasMade(t *testing.T) {
	t.Parallel()
	for name, e := range map[string]*httpfw.Error{
		"NewError":        httpfw.NewError(418, "TEAPOT", "no"),
		"Validation":      httpfw.Validation("no"),
		"Unauthenticated": httpfw.Unauthenticated("no"),
		"Forbidden":       httpfw.Forbidden("NOPE", "no"),
		"NotFound":        httpfw.NotFound("no"),
	} {
		if o := e.Origin(); o.Func != "httpfw_test.TestAnHTTPErrorSaysWhereItWasMade" || o.File != "errlog_test.go" {
			t.Errorf("%s: origin %+v, want this test", name, o)
		}
	}
}
