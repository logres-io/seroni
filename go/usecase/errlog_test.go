package usecase_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

var (
	ratesUnavailable = usecase.MustErrorCode("RATES_UNAVAILABLE")
	thingNotFound    = usecase.MustErrorCode("THING_NOT_FOUND")
)

func logFields(err error) map[string]string {
	m := map[string]string{}
	for _, a := range errlog.Attrs(err) {
		m[a.Key] = a.Value.String()
	}
	return m
}

func TestAnErrorRecordsWhereItWasMadeAndItsCause(t *testing.T) {
	t.Parallel()
	made := usecase.NotFound(thingNotFound, "There is no such thing.")
	if o := made.Origin(); o.Func != "usecase_test.TestAnErrorRecordsWhereItWasMadeAndItsCause" || o.File != "errlog_test.go" {
		t.Fatalf("origin = %+v, want this test", o)
	}
	if made.Reported() || made.Unwrap() != nil {
		t.Fatal("a new error is not reported and has no cause")
	}
	cause := errors.New("dial tcp 10.0.0.7:443: connection refused")
	internal := usecase.Internal(ratesUnavailable).WithCause(cause)
	if !errors.Is(internal, cause) {
		t.Fatal("errors.Is finds the cause")
	}
	if strings.Contains(internal.Error(), "refused") || strings.Contains(internal.Message(), "refused") || len(internal.Details()) != 0 {
		t.Fatalf("the cause must stay out of what a caller sees: %q", internal.Error())
	}
	if internal.Error() != "INTERNAL RATES_UNAVAILABLE: The operation could not be completed (RATES_UNAVAILABLE)." {
		t.Fatalf("Error() = %q", internal.Error())
	}
	if usecase.Internal(ratesUnavailable).WithCause(nil).Unwrap() != nil {
		t.Fatal("a nil cause changes nothing")
	}
	if d := made.WithDetails(map[string]string{"id": "thg_1"}); d.Origin() != made.Origin() {
		t.Fatal("WithDetails keeps the origin")
	}

	got := logFields(fmt.Errorf("pricing the line: %w", internal))
	for k, want := range map[string]string{
		errlog.KeyError:     "pricing the line: " + internal.Error(),
		errlog.KeyType:      "*usecase.Error",
		errlog.KeyKind:      "INTERNAL",
		errlog.KeyCode:      "RATES_UNAVAILABLE",
		errlog.KeyOrigin:    internal.Origin().String(),
		errlog.KeyCause:     cause.Error(),
		errlog.KeyCauseType: "*errors.errorString",
	} {
		if got[k] != want {
			t.Errorf("%s = %q, want %q", k, got[k], want)
		}
	}
	if _, has := logFields(made)[errlog.KeyCause]; has {
		t.Error("an error without a cause has no cause fields")
	}
}

func TestTheRunnerLogsEveryInternalOnceAndSaysSo(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	cause := errors.New("dial tcp 10.0.0.7:443: connection refused")
	run := func(execute func() error) (*usecase.Error, string) {
		t.Helper()
		e.logs.Reset()
		d := e.define(t, testCase{execute: func(context.Context, fw.Context, cmd, database.Conn) (*usecase.Plan[thingEvent], error) {
			return nil, execute()
		}})
		_, err := d.Run(t.Context(), e.cx, cmd{Name: "x"})
		ue, ok := usecase.AsError(err)
		if !ok {
			t.Fatalf("err %v, want a *usecase.Error", err)
		}
		return ue, e.logs.String()
	}

	t.Run("an INTERNAL the use case made", func(t *testing.T) {
		ue, logs := run(func() error { return usecase.Internal(ratesUnavailable).WithCause(cause) })
		if !ue.Reported() || !errlog.Reported(ue) {
			t.Error("the runner logged it, so it is reported")
		}
		if n := strings.Count(logs, `msg="use case failed"`); n != 1 {
			t.Fatalf("logged %d times, want once:\n%s", n, logs)
		}
		for _, want := range []string{
			"level=ERROR", "usecase=test-thing", "step=EXECUTE", "client=acme", "error_kind=INTERNAL",
			"error_code=RATES_UNAVAILABLE", "error_type=*usecase.Error", "connection refused",
			"error_cause_type=*errors.errorString", "error_origin=", "errlog_test.go:",
		} {
			if !strings.Contains(logs, want) {
				t.Errorf("the line lacks %s:\n%s", want, logs)
			}
		}
	})

	t.Run("a plain error", func(t *testing.T) {
		ue, logs := run(func() error { return fmt.Errorf("loading the rates: %w", cause) })
		wantError(t, ue, usecase.KindInternal, "EXECUTE")
		if !ue.Reported() || !ue.Origin().IsZero() || !errors.Is(ue, cause) {
			t.Errorf("reported %v, origin %+v, cause kept %v", ue.Reported(), ue.Origin(), errors.Is(ue, cause))
		}
		for _, want := range []string{`msg="use case failed"`, "step=EXECUTE", "loading the rates: dial tcp", "error_type=*errors.errorString"} {
			if !strings.Contains(logs, want) {
				t.Errorf("the line lacks %s:\n%s", want, logs)
			}
		}
	})

	t.Run("an expected outcome", func(t *testing.T) {
		ue, logs := run(func() error { return usecase.NotFound(thingNotFound, "There is no such thing.") })
		if ue.Reported() {
			t.Error("an expected outcome is not a failure the runner reports")
		}
		if strings.Contains(logs, "level=ERROR") {
			t.Errorf("an expected outcome is not logged at ERROR:\n%s", logs)
		}
		if ue.Origin().IsZero() {
			t.Error("it still says where it was made")
		}
	})
}
