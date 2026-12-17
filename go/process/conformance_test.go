package process_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/process"
)

// vectorDir holds the process documents every implementation must build byte for byte. The specs
// below are the vectors' inputs: another language declares the same ones in its own API.
const vectorDir = "../../conformance/process"

type (
	vectorState struct{}
	vectorEvent struct{}
)

func vectorNoOp(
	context.Context, process.TypedInstance[vectorState], vectorEvent,
) (*process.Decision[vectorState], error) {
	return nil, nil //nolint:nilnil // never called: only the spec is built
}

func byOrder() []process.CorrelationDef {
	return []process.CorrelationDef{{Key: "order_id", Path: "$.orderId"}}
}

func tripVector() *process.Builder[vectorState] {
	a := process.Define[vectorState]("haul:trips:standard-execution").Name("Standard Trip Execution").Scenario("haul:trips:trip-execution").
		InitialState("in_transit").Stage("transit", "In Transit").
		State("in_transit", "transit", &process.StateTimeout{After: 12 * time.Hour, To: "overdue", Label: "ETA +12h"}).
		State("overdue", "transit", nil).Terminal("completed", process.OutcomeCompleted).DispatchTarget("notify:send-eta", "notify-app")
	process.OnEvent(a, "haul:trips:trip:started", process.TriggerConfig{
		WhenMissing: process.StartIfMissing, Correlate: []process.CorrelationDef{{Key: "trip_id", Path: "$.tripId"}},
		AllowedNextStates: []string{"in_transit"}, EmitsDispatchCodes: []string{"notify:send-eta"},
	}, vectorNoOp)
	process.OnEvent(a, "haul:trips:trip:completed", process.TriggerConfig{
		From: []string{"in_transit", "overdue"}, WhenMissing: process.IgnoreIfMissing,
		Correlate: []process.CorrelationDef{{Key: "trip_id", Path: "$.tripId"}}, AllowedNextStates: []string{"completed"},
	}, vectorNoOp)
	return a
}

func acmeQAVector() *process.Builder[vectorState] {
	b := process.Define[vectorState]("acme-int:fulfil:acme-qa").Name("Acme QA Fulfilment").Scenario("fulfil:orders:fulfilment-lifecycle").ClientScoped("acme").
		InitialState("awaiting_pick").
		State("awaiting_pick", "picking", &process.StateTimeout{After: 4 * time.Hour, To: "escalated", Label: "pick SLA 4h"}).
		State("qa_hold", "qa", nil).State("escalated", "", nil).Terminal("completed", process.OutcomeCompleted).
		DispatchTarget("warehouse:pick-order", "warehouse-app").DispatchTarget("acme-int:request-qa", "acme-qa")
	process.OnEvent(b, "fulfil:orders:order:released", process.TriggerConfig{From: []string{"*"}, WhenMissing: process.StartIfMissing, Correlate: byOrder(), AllowedNextStates: []string{"awaiting_pick"}, EmitsDispatchCodes: []string{"warehouse:pick-order"}}, vectorNoOp)
	process.OnEvent(b, "warehouse:picking:order:picked", process.TriggerConfig{From: []string{"awaiting_pick", "escalated"}, WhenMissing: process.DeferIfMissing, DeferMaxWait: 600 * time.Second, Correlate: byOrder(), AllowedNextStates: []string{"qa_hold", "completed"}, EmitsDispatchCodes: []string{"acme-int:request-qa"}}, vectorNoOp)
	return b
}

func fulfilmentVector() *process.Builder[vectorState] {
	c := process.Define[vectorState]("acme-int:fulfil:acme-qa-fulfilment").Name("Acme QA-Hold Fulfilment").Scenario("fulfil:orders:fulfilment-lifecycle").ClientScoped("acme").
		InitialState("awaiting_pick").Stage("picking", "Picking").Stage("qa", "QA Inspection").
		State("awaiting_pick", "picking", &process.StateTimeout{After: 4 * time.Hour, To: "escalated", Label: "pick SLA 4h"}).
		State("qa_hold", "qa", nil).State("escalated", "", nil).Terminal("completed", process.OutcomeCompleted).Terminal("cancelled", process.OutcomeCancelled).
		DispatchTarget("warehouse:pick-order", "warehouse-app").DispatchTarget("acme-int:request-qa", "acme-qa").DispatchTarget("warehouse:cancel-pick", "warehouse-app")
	process.OnEvent(c, "fulfil:orders:order:released", process.TriggerConfig{WhenMissing: process.StartIfMissing, Correlate: byOrder(), AllowedNextStates: []string{"awaiting_pick"}, EmitsDispatchCodes: []string{"warehouse:pick-order"}}, vectorNoOp)
	process.OnEvent(c, "warehouse:picking:order:picked", process.TriggerConfig{From: []string{"awaiting_pick", "escalated"}, WhenMissing: process.DeferIfMissing, DeferMaxWait: 10 * time.Minute, Correlate: byOrder(), AllowedNextStates: []string{"qa_hold", "completed"}, EmitsDispatchCodes: []string{"acme-int:request-qa"}}, vectorNoOp)
	process.OnEvent(c, "fulfil:orders:order:cancelled", process.TriggerConfig{From: []string{process.FromAnyActive}, Correlate: byOrder(), AllowedNextStates: []string{"cancelled"}, EmitsDispatchCodes: []string{"warehouse:cancel-pick"}}, vectorNoOp)
	return c
}

// richVector has what the simple ones lack: characters to escape, a code point above U+FFFF next to
// one below it (their order differs between UTF-8 and UTF-16), barriers, and default timeout labels.
func richVector() *process.Builder[vectorState] {
	emoji := "\U0001F600"
	pua := "\uE000"
	b := process.Define[vectorState]("acme:flow:rich").
		Name("Rich flow").Description("A rich <flow> & more").
		Scenario("acme:flow:sc").ClientScoped("acme", "zeta").
		InitialState("start-here").
		Stage("s1", "Stage One").Stage("s2", "Stage Two").
		State("start-here", "s1", &process.StateTimeout{After: 90 * time.Minute, To: "wait"}).
		State("wait", "s2", &process.StateTimeout{After: 3661 * time.Second, To: "start-here", Label: "back --> again"}).
		State(pua, "", nil).
		State(emoji, "", nil).
		Terminal("done", process.OutcomeCompleted).
		Terminal("cancelled", process.OutcomeCancelled).
		Barrier("wait", []string{"picked", "paid"}, pua, "").
		Barrier("wait", []string{"x"}, "done", "joined --> ok").
		DispatchTarget("z:b", "conn-z").DispatchTarget("a:c", "")
	process.OnEvent(b, "acme:flow:order:placed", process.TriggerConfig{
		WhenMissing:        process.StartIfMissing,
		Correlate:          []process.CorrelationDef{{Key: "order_id", Path: "$.orderId"}},
		AllowedNextStates:  []string{"start-here"},
		EmitsDispatchCodes: []string{"z:b", "a:c", "a-d:x"},
	}, vectorNoOp)
	process.OnEvent(b, "acme:flow:order:paid", process.TriggerConfig{
		From:              []string{"start-here", "wait"},
		WhenMissing:       process.DeferIfMissing,
		DeferMaxWait:      10 * time.Minute,
		Correlate:         []process.CorrelationDef{{Key: "order_id", Path: "$.orderId"}, {Key: "pay_id", Path: "$.payId"}},
		AllowedNextStates: []string{"wait", pua, emoji},
	}, vectorNoOp)
	process.OnEvent(b, "acme:flow:order:cancel", process.TriggerConfig{
		From:              []string{process.FromAnyActive},
		Correlate:         []process.CorrelationDef{{Key: "order_id", Path: "$.orderId"}},
		AllowedNextStates: []string{"cancelled"},
	}, vectorNoOp)
	process.OnEvent(b, "acme:flow:a->b:c", process.TriggerConfig{
		From:               []string{"wait"},
		Correlate:          []process.CorrelationDef{{Key: "order_id", Path: "$.orderId"}},
		AllowedNextStates:  []string{"done"},
		EmitsDispatchCodes: []string{"a:b", "a\u2000b", "a\u3000b"},
	}, vectorNoOp)
	return b
}

func invalidVector() *process.Builder[vectorState] {
	bad := process.Define[vectorState]("one:two").Name("  ").InitialState("nope").
		State("a", "", &process.StateTimeout{After: time.Hour, To: "ghost"})
	process.OnEvent(bad, "x:y:z:w", process.TriggerConfig{From: []string{"zz"}, AllowedNextStates: []string{"q"}}, vectorNoOp)
	bad.Barrier("a", nil, "gone", "")
	return bad
}

func vector(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(vectorDir, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestProcessDocumentsMatchTheSharedVectors(t *testing.T) {
	for name, b := range map[string]*process.Builder[vectorState]{
		"trip": tripVector(), "acme-qa": acmeQAVector(),
		"fulfilment": fulfilmentVector(), "rich": richVector(),
	} {
		t.Run(name, func(t *testing.T) {
			spec, err := b.Build()
			if err != nil {
				t.Fatal(err)
			}
			if got, want := spec.Mermaid(), vector(t, name+".mermaid.txt"); got != want {
				t.Errorf("mermaid:\n%s\nwant:\n%s", got, want)
			}
			graph, err := spec.GraphJSON()
			if err != nil {
				t.Fatal(err)
			}
			if want := vector(t, name+".graph.json"); string(graph) != want {
				t.Errorf("graph:\n%s\nwant:\n%s", graph, want)
			}
		})
	}
}

func TestAnInvalidSpecReportsTheSharedProblems(t *testing.T) {
	_, err := invalidVector().Build()
	if err == nil {
		t.Fatal("an invalid spec was built")
	}
	if want := vector(t, "invalid-spec.errors.txt"); err.Error() != want {
		t.Errorf("problems:\n%s\nwant:\n%s", err, want)
	}
}
