package usecase_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
)

// A use-case run is one span beneath the active span (tracing contract section 6).

// tracedRun runs f inside a root span and returns the decision made for the part and its spans,
// kept or not.
func tracedRun(t *testing.T, e *env, f func(ctx context.Context)) (trace.KeepReason, []trace.SpanData) {
	t.Helper()
	var (
		mu     sync.Mutex
		spans  []trace.SpanData
		reason trace.KeepReason
	)
	tracer, err := trace.New(trace.Options{
		Now: e.clock.Now, Ratio: 1, IDs: trace.NewSeededIDs([32]byte{5}),
		Sink:    func(s []trace.SpanData) { mu.Lock(); defer mu.Unlock(); spans = append(spans, s...) },
		Decided: func(d trace.Decision) { mu.Lock(); defer mu.Unlock(); reason = d.Reason },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, root := tracer.Root(t.Context(), trace.Server, "POST /things")
	f(ctx)
	root.End()
	mu.Lock()
	defer mu.Unlock()
	return reason, spans
}

func useCaseSpan(t *testing.T, spans []trace.SpanData) (trace.SpanData, map[string]string) {
	t.Helper()
	for _, s := range spans {
		if s.Name == "usecase test-thing" {
			attrs := map[string]string{}
			for _, a := range s.Attrs {
				attrs[a.Key] = a.Str()
			}
			return s, attrs
		}
	}
	t.Fatalf("no use-case span among %d spans", len(spans))
	return trace.SpanData{}, nil
}

func TestACommittedRunIsOneInternalSpan(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: e.insertPlan(thingRepo{})})
	reason, spans := tracedRun(t, e, func(ctx context.Context) {
		if _, err := d.Run(ctx, e.cx, cmd{Name: "v1"}); err != nil {
			t.Fatal(err)
		}
	})
	s, attrs := useCaseSpan(t, spans)
	if len(spans) == 0 {
		t.Fatal("no spans")
	}
	root := spans[len(spans)-1]
	if s.Kind != trace.Internal || s.Status != trace.Unset || s.Parent != root.SpanID || s.TraceID != root.TraceID {
		t.Errorf("span %+v under root %s", s, root.SpanID)
	}
	if attrs["fw.usecase.outcome"] != "committed" || reason != trace.KeptShare {
		t.Errorf("attributes %v, part kept as %v", attrs, reason)
	}
}

func TestAnExpectedOutcomeIsAnAttributeAndNotAnError(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	refused := e.define(t, testCase{execute: func(context.Context, fw.Context, cmd, *database.DB) (*usecase.Plan[thingEvent], error) {
		return nil, usecase.NotFound(usecase.MustErrorCode("THING_NOT_FOUND"), "There is no such thing.")
	}})
	_, spans := tracedRun(t, e, func(ctx context.Context) {
		_, err := refused.Run(ctx, e.cx, cmd{Name: "v1"})
		wantError(t, err, usecase.KindNotFound, "THING_NOT_FOUND")
	})
	s, attrs := useCaseSpan(t, spans)
	if s.Status != trace.Unset || attrs["fw.usecase.outcome"] != "not_found" || attrs["fw.usecase.code"] != "THING_NOT_FOUND" {
		t.Errorf("status %v, attributes %v", s.Status, attrs)
	}

	unchanged := e.define(t, testCase{execute: func(context.Context, fw.Context, cmd, *database.DB) (*usecase.Plan[thingEvent], error) {
		return usecase.NoChange[thingEvent](), nil
	}})
	_, spans = tracedRun(t, e, func(ctx context.Context) {
		if _, err := unchanged.Run(ctx, e.cx, cmd{Name: "v1"}); err != nil {
			t.Fatal(err)
		}
	})
	if s, attrs := useCaseSpan(t, spans); s.Status != trace.Unset || attrs["fw.usecase.outcome"] != "no_change" {
		t.Errorf("status %v, attributes %v", s.Status, attrs)
	}
}

type ratesDownError struct{ host string }

func (e *ratesDownError) Error() string { return "dial " + e.host + ": connection refused" }

func TestAnInternalFailureIsAnErrorThatKeepsThePartAndHidesItsCause(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(context.Context, fw.Context, cmd, *database.DB) (*usecase.Plan[thingEvent], error) {
		return nil, &ratesDownError{host: "rates.internal"}
	}})
	reason, spans := tracedRun(t, e, func(ctx context.Context) {
		_, err := d.Run(ctx, e.cx, cmd{Name: "v1"})
		wantError(t, err, usecase.KindInternal, "EXECUTE")
	})
	s, attrs := useCaseSpan(t, spans)
	if reason != trace.KeptError || s.Status != trace.Error || attrs["fw.usecase.outcome"] != "internal" || attrs["fw.usecase.code"] != "EXECUTE" {
		t.Errorf("part kept as %v, status %v, attributes %v", reason, s.Status, attrs)
	}
	if attrs[trace.AttrErrorType] != "*usecase_test.ratesDownError" {
		t.Errorf("error.type %q, want the type of what failed underneath", attrs[trace.AttrErrorType])
	}
	if strings.Contains(s.Message, "rates.internal") || !strings.HasPrefix(s.Message, "INTERNAL EXECUTE") {
		t.Errorf("the span's message %q must be the error's own text, never the cause's", s.Message)
	}
	if !strings.Contains(e.logs.String(), "trace_id="+s.TraceID.String()) {
		t.Errorf("the runner's log line does not name the trace:\n%s", e.logs.String())
	}
}

func TestAConflictRetryIsAnEventOnTheOneSpan(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if _, err := e.define(t, testCase{execute: e.insertPlan(thingRepo{})}).Run(t.Context(), e.cx, cmd{Name: "v1"}); err != nil {
		t.Fatal(err)
	}
	var id string
	_ = e.db.Pool().QueryRow(t.Context(), "SELECT id FROM things").Scan(&id)
	var attempts atomic.Int32
	rename := testCase{attempts: &attempts, execute: func(ctx context.Context, cx fw.Context, c cmd, db *database.DB) (*usecase.Plan[thingEvent], error) {
		loaded, found, err := thingRepo{}.Find(ctx, db, cx.Client(), id)
		if err != nil || !found {
			return nil, errors.New("not found")
		}
		if attempts.Load() <= 2 { // someone else commits between the load and the write, twice
			if _, err := db.Pool().Exec(ctx, "UPDATE things SET version = version + 1 WHERE id = $1", id); err != nil {
				return nil, err
			}
		}
		changed := loaded.Get()
		changed.name = c.Name
		return usecase.NewPlan(e.created(cx, changed), usecase.Update(loaded.With(changed), thingRepo{})), nil
	}}
	retry, err := usecase.Retry(3, time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	d := e.define(t, rename, usecase.WithConflictPolicy(retry))
	_, spans := tracedRun(t, e, func(ctx context.Context) {
		if _, err := d.Run(ctx, e.cx, cmd{Name: "v2"}); err != nil {
			t.Fatal(err)
		}
	})
	n := 0
	for _, s := range spans {
		if s.Name == "usecase test-thing" {
			n++
		}
	}
	s, attrs := useCaseSpan(t, spans)
	if n != 1 || len(s.Events) != 2 || s.Events[0].Name != "retry" || s.Events[1].Attrs[0].Int64() != 2 || attrs["fw.usecase.outcome"] != "committed" {
		t.Errorf("%d use-case spans, events %+v, attributes %v: want one span with two retry events", n, s.Events, attrs)
	}
}

func TestARunWithoutATraceIsUnchanged(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if _, err := e.define(t, testCase{execute: e.insertPlan(thingRepo{})}).Run(t.Context(), e.cx, cmd{Name: "v1"}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(e.logs.String(), "trace_id") {
		t.Errorf("a run without a span logged a trace id:\n%s", e.logs.String())
	}
}

func TestOutboxRowsCarryTheUseCasesTraceContextBesideThePayload(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: e.insertPlan(thingRepo{})})
	_, spans := tracedRun(t, e, func(ctx context.Context) {
		if _, err := d.Run(ctx, e.cx, cmd{Name: "v1"}); err != nil {
			t.Fatal(err)
		}
	})
	s, _ := useCaseSpan(t, spans)
	rows, err := e.db.Pool().Query(t.Context(), "SELECT type, payload, headers->>'traceparent', headers->>'tracestate' FROM outbox_messages")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	seen := 0
	for rows.Next() {
		var typ, payload string
		var parent, state *string
		if err := rows.Scan(&typ, &payload, &parent, &state); err != nil {
			t.Fatal(err)
		}
		seen++
		if want := "00-" + s.TraceID.String() + "-" + s.SpanID.String() + "-01"; parent == nil || *parent != want {
			t.Errorf("%s row: traceparent %v, want the use-case span %s", typ, parent, want)
		}
		if state == nil {
			t.Fatalf("%s row: no tracestate", typ)
		}
		if written, ok := trace.WrittenAt(*state); !ok || !written.Equal(e.clock.Now().Truncate(time.Second)) {
			t.Errorf("%s row: tracestate %q does not say when the row was written", typ, *state)
		}
		// the payload is the batch item: an endpoint may refuse an item with a key it does not know
		if strings.Contains(payload, "traceparent") || strings.Contains(payload, "tracestate") {
			t.Errorf("%s row: the trace context is in the payload: %s", typ, payload)
		}
	}
	if err := rows.Err(); err != nil || seen == 0 {
		t.Fatalf("%d outbox rows, %v", seen, err)
	}

	// outside a trace the column stays NULL, as before
	if _, err := d.Run(t.Context(), e.cx, cmd{Name: "v2"}); err != nil {
		t.Fatal(err)
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages WHERE headers IS NULL"); n == 0 {
		t.Error("a row written outside a trace has headers")
	}
}
