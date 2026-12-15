package workflow_test

import (
	"encoding/json/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"seroni.logres.io/go/workflow"
)

type mermaidConformance struct {
	Cases []struct {
		Name     string `json:"name"`
		Workflow string `json:"workflow"`
		Initial  string `json:"initial"`
		States   []struct {
			Name          string   `json:"name"`
			Label         string   `json:"label"`
			Kind          string   `json:"kind"`
			Transitions   []string `json:"transitions"`
			TimeoutTarget string   `json:"timeoutTarget"`
			ErrorTarget   string   `json:"errorTarget"`
			Terminal      bool     `json:"terminal"`
		} `json:"states"`
		Expected string `json:"expected"`
	} `json:"cases"`
}

func TestMermaidConformanceVector(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile(filepath.Join("..", "..", "conformance", "workflows", "mermaid.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vec mermaidConformance
	if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatal(err)
	}
	for _, c := range vec.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			kind := workflow.NewKind[struct{}, struct{}, struct{}](c.Workflow, workflow.InitialState(workflow.StateName(c.Initial)))
			spec := workflow.Define(kind, func(struct{}) struct{} { return struct{}{} })
			for _, st := range c.States {
				var opts []workflow.StateOption
				if st.Label != "" {
					opts = append(opts, workflow.Label(st.Label))
				}
				if len(st.Transitions) > 0 {
					ts := make([]workflow.StateName, len(st.Transitions))
					for i, x := range st.Transitions {
						ts[i] = workflow.StateName(x)
					}
					opts = append(opts, workflow.TransitionsTo(ts...))
				}
				if st.TimeoutTarget != "" {
					opts = append(opts, workflow.TimeoutTo(workflow.StateName(st.TimeoutTarget)))
				}
				if st.ErrorTarget != "" {
					opts = append(opts, workflow.OnPermanentFailure(workflow.StateName(st.ErrorTarget)))
				}
				if st.Terminal {
					opts = append(opts, workflow.Terminal())
				}
				sn := workflow.StateName(st.Name)
				switch st.Kind {
				case "TX":
					spec.TxState(sn, func(*workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
						return workflow.Complete(struct{}{}, struct{}{}), nil
					}, opts...)
				case "EXTERNAL":
					spec.ExternalState(sn, func(*workflow.ExternalContext[struct{}]) (workflow.Transition[struct{}], error) {
						return workflow.Complete(struct{}{}, struct{}{}), nil
					}, opts...)
				case "WAIT":
					spec.WaitState(sn, func(workflow.RunMeta, struct{}) workflow.WaitSpec[struct{}] {
						return workflow.NewWait[struct{}]()
					}, opts...)
				default:
					t.Fatalf("unknown state kind %q", st.Kind)
				}
			}
			if probs := spec.Validate(); len(probs) > 0 {
				t.Fatalf("unexpected validation problems: %v", probs)
			}
			got := spec.Mermaid()
			if got != c.Expected {
				t.Errorf("mermaid mismatch\ngot:\n%s\nwant:\n%s", got, c.Expected)
			}
		})
	}
}

func TestGraphValidationCatchesDefects(t *testing.T) {
	t.Parallel()
	noopTx := func(*workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
		return workflow.Complete(struct{}{}, struct{}{}), nil
	}
	kind := workflow.NewKind[struct{}, struct{}, struct{}]("bad-graph",
		workflow.InitialState("start"),
		workflow.Stages(workflow.NewStage("s1", "Stage 1")),
	)
	spec := workflow.Define(kind, func(struct{}) struct{} { return struct{}{} }).
		TxState("start", noopTx, workflow.TransitionsTo("missing-target"), workflow.StageOf("unknown-stage")).
		TxState("orphan", noopTx) // unreachable and neither outgoing nor Terminal

	probs := spec.Validate()
	joined := strings.Join(probs, "\n")
	for _, want := range []string{
		`transition target "missing-target" is not defined`,
		`stage "unknown-stage" is not declared`,
		`state "orphan": must declare TransitionsTo(...) or Terminal()`,
		`state "orphan": unreachable from initial state "start"`,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("expected problem containing %q, got:\n%s", want, joined)
		}
	}
}
