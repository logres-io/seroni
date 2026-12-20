package usecase_test

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

func TestNoChangeCommitsNothingAndRecordsNoChangeOutcome(t *testing.T) {
	t.Parallel()
	e := newEnv(t)

	uc := e.define(t, testCase{
		execute: func(_ context.Context, _ fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			if c.Name == "already-same" {
				return usecase.NoChange[thingEvent](), nil
			}
			if c.Name == "not-due" {
				return usecase.NoChangeBecause[thingEvent]("not due yet"), nil
			}
			return nil, usecase.BusinessRule(usecase.MustErrorCode("OTHER"), "other")
		},
	})

	done, err := uc.Run(t.Context(), e.cx, cmd{Name: "already-same"})
	if err != nil {
		t.Fatalf("NoChange returned error: %v", err)
	}
	if done.Changed() {
		t.Fatal("expected Changed() == false for NoChange")
	}
	if _, ok := done.Event(); ok {
		t.Fatal("expected Event() ok == false for NoChange")
	}
	if done.NoChangeReason() != "" {
		t.Fatalf("expected empty reason, got %q", done.NoChangeReason())
	}

	done2, err := uc.Run(t.Context(), e.cx, cmd{Name: "not-due"})
	if err != nil {
		t.Fatalf("NoChangeBecause returned error: %v", err)
	}
	if done2.Changed() || done2.NoChangeReason() != "not due yet" {
		t.Fatalf("Changed=%v Reason=%q", done2.Changed(), done2.NoChangeReason())
	}

	// Verify nothing was written to outbox_messages or things.
	if n := e.count(t, "SELECT count(*) FROM outbox_messages"); n != 0 {
		t.Fatalf("outbox_messages count = %d, want 0", n)
	}
	if n := e.count(t, "SELECT count(*) FROM things"); n != 0 {
		t.Fatalf("things count = %d, want 0", n)
	}

	// Verify Prometheus metrics recorded outcome="no_change" = 2 and NOT "business_rule".
	var buf bytes.Buffer
	if err := writeMetrics(&buf, e); err != nil {
		t.Fatal(err)
	}
	scrape := buf.String()
	if !strings.Contains(scrape, `fw_usecase_runs_total{usecase="test-thing",outcome="no_change"} 2`) {
		t.Fatalf("expected no_change metric count 2, got:\n%s", scrape)
	}
	if strings.Contains(scrape, `outcome="business_rule"`) {
		t.Fatalf("NoChange must not pollute business_rule metrics:\n%s", scrape)
	}
}
