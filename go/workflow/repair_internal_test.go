package workflow

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"seroni.logres.io/go/errlog"
)

// Whatever panics while a run is repaired, repairOne returns, so the pass goes on.
func TestRepairOneTurnsAPanicIntoTheRunsError(t *testing.T) {
	var log bytes.Buffer
	w := &Workflows{log: slog.New(slog.NewTextHandler(&log, nil))} // no database: delivering panics
	ok, err := w.repairOne(t.Context(), overdueRun{id: "wfr_1", client: "acme", workflow: "k", seq: 1})
	if _, is := errors.AsType[*errlog.PanicError](err); ok || !is {
		t.Fatalf("ok=%v err=%v, want the panic", ok, err)
	}
	if out := log.String(); !strings.Contains(out, "run=wfr_1") || !strings.Contains(out, "repair.go") {
		t.Errorf("the log names no run or has no stack: %s", out)
	}
}
