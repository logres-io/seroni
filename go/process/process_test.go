package process_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"tarva.logres.io/go/process"
)

type tripState struct {
	TripID string `json:"tripId"`
	Stops  int    `json:"stops"`
}

type tripStarted struct {
	TripID string `json:"tripId"`
	Stops  int    `json:"stops"`
}

type tripCompleted struct {
	TripID string `json:"tripId"`
}

func TestSpecBuildMermaidAndHandleDecision(t *testing.T) {
	b := process.Define[tripState]("haul:trips:standard-execution").
		Name("Standard Trip Execution").
		Scenario("haul:trips:trip-execution").
		InitialState("in_transit").
		Stage("transit", "In Transit").
		State("in_transit", "transit", &process.StateTimeout{After: 12 * time.Hour, To: "overdue", Label: "ETA +12h"}).
		State("overdue", "transit", nil).
		Terminal("completed", process.OutcomeCompleted).
		DispatchTarget("notify:send-eta", "notify-app")

	process.OnEvent(b, "haul:trips:trip:started", process.TriggerConfig{
		WhenMissing:        process.StartIfMissing,
		Correlate:          []process.CorrelationDef{{Key: "trip_id", Path: "$.tripId"}},
		AllowedNextStates:  []string{"in_transit"},
		EmitsDispatchCodes: []string{"notify:send-eta"},
	}, func(_ context.Context, _ process.TypedInstance[tripState], ev tripStarted) (*process.Decision[tripState], error) {
		return process.GoTo("in_transit", tripState{TripID: ev.TripID, Stops: ev.Stops}).
			Dispatch("notify:send-eta", map[string]any{"tripId": ev.TripID}, ev.TripID), nil
	})

	process.OnEvent(b, "haul:trips:trip:completed", process.TriggerConfig{
		From:              []string{"in_transit", "overdue"},
		WhenMissing:       process.IgnoreIfMissing,
		Correlate:         []process.CorrelationDef{{Key: "trip_id", Path: "$.tripId"}},
		AllowedNextStates: []string{"completed"},
	}, func(_ context.Context, inst process.TypedInstance[tripState], _ tripCompleted) (*process.Decision[tripState], error) {
		return process.GoTo("completed", inst.Data), nil
	})

	spec, err := b.Build()
	if err != nil {
		t.Fatalf("Build failed: %v", err)
	}
	if !strings.HasPrefix(spec.Mermaid(), "stateDiagram-v2\n") {
		t.Fatalf("unexpected mermaid:\n%s", spec.Mermaid())
	}
	for line := range strings.SplitSeq(spec.Mermaid(), "\n") {
		if _, lbl, ok := strings.Cut(line, " : "); ok && strings.Contains(lbl, "->") {
			t.Fatalf("mermaid label contains unsafe arrow: %s", lbl)
		}
	}

	raw, err := spec.GraphJSON()
	if err != nil {
		t.Fatalf("GraphJSON failed: %v", err)
	}
	if !json.Valid(raw) {
		t.Fatalf("invalid graph json: %s", raw)
	}

	resp, err := spec.HandleDecision(context.Background(), process.DecisionRequest{
		ProtocolVersion: 1,
		ProcessCode:     spec.Code(),
		Instance: process.DecisionInstanceRef{
			ID: "pmi_1", ClientID: "clt_1", IsNew: true, State: "in_transit",
			Keys: map[string]string{"trip_id": "TRP-9"},
		},
		Trigger: process.DecisionTriggerRef{
			Kind: "EVENT", EventID: "evn_1", EventType: "haul:trips:trip:started",
			Data: json.RawMessage(`{"tripId":"TRP-9","stops":4}`),
		},
	})
	if err != nil {
		t.Fatalf("HandleDecision failed: %v", err)
	}
	if resp.Outcome != process.DecisionTransition || resp.NextState != "in_transit" || len(resp.DispatchJobs) != 1 {
		t.Fatalf("unexpected decision: %+v", resp)
	}
}
