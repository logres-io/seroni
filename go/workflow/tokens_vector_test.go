package workflow_test

// The runner of conformance/workflows/tokens.json: how long a run holds a wait token, and what a
// signal for that token does at each moment. Every resume's outcome and every case's 'expect' are
// checked.
//
// This file is the reference for the workflow kinds the vector's 'kinds' member names: every other
// language defines the same kinds in its own code.

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
)

type tokensIn struct{}

type tokensData struct {
	Got []int `json:"got"`
}

type tokensOut struct {
	Ok bool `json:"ok"`
}

type tokensDecision struct {
	V int `json:"v"`
}

type tokensGoOn struct{}

var (
	tokensDecisionTok = workflow.NewToken[tokensDecision]("decision")
	tokensGoOnTok     = workflow.NewToken[tokensGoOn]("go-on")
)

// tokensKind builds t-release (keep false) and t-keep (keep true): 'ask' waits on decision:k1 with
// a timeout of 1h to 'hold'; its handler appends v to data.got and completes {ok:true} at two
// entries, otherwise goes to 'hold'. 'hold' waits on go-on:k1 (no timeout) and goes to 'ask'. Only
// the wait of 'ask' keeps its tokens, and only in t-keep.
func tokensKind(name string, keep bool) (workflow.Kind[tokensIn, tokensData, tokensOut], *workflow.Spec[tokensIn, tokensData, tokensOut]) {
	k := workflow.NewKind[tokensIn, tokensData, tokensOut](name, workflow.InitialState("ask"))
	spec := workflow.Define(k, func(tokensIn) tokensData { return tokensData{Got: []int{}} }).
		WaitState("ask", func(_ workflow.RunMeta, _ tokensData) workflow.WaitSpec[tokensData] {
			w := workflow.OnSignal(workflow.NewWait[tokensData](), tokensDecisionTok.For("k1"),
				func(s *workflow.SignalContext[tokensData], p tokensDecision) (workflow.Transition[tokensData], error) {
					s.Data.Got = append(s.Data.Got, p.V)
					if len(s.Data.Got) == 2 {
						return workflow.Complete(tokensOut{Ok: true}, s.Data), nil
					}
					return workflow.Goto("hold", s.Data), nil
				}).WithTimeout(time.Hour, "hold")
			if keep {
				w = w.KeepTokens()
			}
			return w
		}, workflow.TransitionsTo("hold"), workflow.TimeoutTo("hold"), workflow.Terminal()).
		WaitState("hold", func(_ workflow.RunMeta, _ tokensData) workflow.WaitSpec[tokensData] {
			return workflow.OnSignal(workflow.NewWait[tokensData](), tokensGoOnTok.For("k1"),
				func(s *workflow.SignalContext[tokensData], _ tokensGoOn) (workflow.Transition[tokensData], error) {
					return workflow.Goto("ask", s.Data), nil
				})
		}, workflow.TransitionsTo("ask"))
	return k, spec
}

var tokensKindNames = []string{"t-keep", "t-release"}

type tokensStep struct {
	Resume  string         `json:"resume,omitzero"`
	Data    jsontext.Value `json:"data,omitzero"`
	Outcome string         `json:"outcome,omitzero"`
	Deliver bool           `json:"deliver,omitzero"`
	Advance string         `json:"advance,omitzero"`
}

type tokensVector struct {
	Kinds map[string]string `json:"kinds"`
	Cases []struct {
		Name   string       `json:"name"`
		Kind   string       `json:"kind"`
		Claim  []string     `json:"claim"`
		Steps  []tokensStep `json:"steps"`
		Expect struct {
			Status string `json:"status"`
			State  string `json:"state"`
			Got    []int  `json:"got"`
		} `json:"expect"`
	} `json:"cases"`
}

func TestTokensVector(t *testing.T) {
	var vec tokensVector
	conformance.ReadJSON(t, "workflows/tokens.json", &vec)
	if got := slices.Sorted(maps.Keys(vec.Kinds)); !slices.Equal(got, tokensKindNames) {
		t.Fatalf("tokens.json 'kinds' names %v, this test defines %v", got, tokensKindNames)
	}
	if len(vec.Cases) == 0 {
		t.Fatal("tokens.json has no cases")
	}
	for _, c := range vec.Cases {
		t.Run(c.Name, func(t *testing.T) {
			if !slices.Contains(tokensKindNames, c.Kind) {
				t.Fatalf("unknown kind %q", c.Kind)
			}
			k, spec := tokensKind(c.Kind, c.Kind == "t-keep")
			rig := newRig(t, rigOptions{register: func(wf *workflow.Workflows) error { return workflow.Register(wf, spec) }})
			cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
			ctx := context.Background()

			var opts []workflow.StartOption
			if len(c.Claim) > 0 {
				opts = append(opts, workflow.Claim(c.Claim...))
			}
			started, err := workflow.Start(rig.wf, cx, k, tokensIn{}, opts...)
			if err != nil {
				t.Fatalf("start: %v", err)
			}
			id := started.ID()
			if err := runPlanStep(t, rig, cx, id, started.Step()); err != nil {
				t.Fatalf("start: %v", err)
			}

			for i, s := range c.Steps {
				switch {
				case s.Resume != "":
					got := tokensResume(t, rig, cx, id, s)
					if got != s.Outcome {
						t.Errorf("step %d: resume %s %s: outcome %s, want %s", i, s.Resume, s.Data, got, s.Outcome)
					}
				case s.Deliver:
					if _, err := rig.platform.Run(ctx); err != nil {
						t.Fatalf("step %d: deliver: %v", i, err)
					}
				case s.Advance != "":
					d, err := time.ParseDuration(s.Advance)
					if err != nil {
						t.Fatalf("step %d: advance %q: %v", i, s.Advance, err)
					}
					rig.clock.Advance(d)
				default:
					t.Fatalf("step %d: unknown step %+v", i, s)
				}
			}

			v, ok, err := rig.wf.View(ctx, cx, id)
			if err != nil || !ok {
				t.Fatalf("view: ok=%v err=%v", ok, err)
			}
			if string(v.State) != c.Expect.Status {
				t.Errorf("status %s, want %s", v.State, c.Expect.Status)
			}
			if c.Expect.State != "" && v.CurrentState != c.Expect.State {
				t.Errorf("state %s, want %s", v.CurrentState, c.Expect.State)
			}
			p, ok, err := rig.wf.Payload(ctx, cx, id, false)
			if err != nil || !ok {
				t.Fatalf("payload: ok=%v err=%v", ok, err)
			}
			var data tokensData
			if err := json.Unmarshal(p.Data, &data); err != nil {
				t.Fatalf("decode data %s: %v", p.Data, err)
			}
			if !slices.Equal(data.Got, c.Expect.Got) || data.Got == nil {
				t.Errorf("data.got %v, want %v", data.Got, c.Expect.Got)
			}
		})
	}
}

// tokensResume resumes the step's token with RequireActive inside a use case and answers 'stored'
// or 'not_found'; any other result fails the test.
func tokensResume(t *testing.T, rig *wfRig, cx fw.Context, runID string, s tokensStep) string {
	t.Helper()
	name, key, ok := strings.Cut(s.Resume, ":")
	if !ok {
		t.Fatalf("resume %q: no key", s.Resume)
	}
	var r workflow.Resumed
	var err error
	switch name {
	case "decision":
		var p tokensDecision
		if err := json.Unmarshal(s.Data, &p); err != nil {
			t.Fatalf("resume %q: data: %v", s.Resume, err)
		}
		r, err = workflow.Resume(rig.wf, cx, tokensDecisionTok.For(key), p, workflow.RequireActive())
	case "go-on":
		r, err = workflow.Resume(rig.wf, cx, tokensGoOnTok.For(key), tokensGoOn{}, workflow.RequireActive())
	default:
		t.Fatalf("resume %q: unknown token", s.Resume)
	}
	if err != nil {
		t.Fatalf("resume %q: %v", s.Resume, err)
	}
	err = runPlanStep(t, rig, cx, runID, r.Step())
	if err == nil {
		return "stored"
	}
	if ue, ok := usecase.AsError(err); ok && ue.Kind() == usecase.KindNotFound && ue.Code() == "WORKFLOW_WAIT_NOT_FOUND" {
		return "not_found"
	}
	t.Fatalf("resume %q: %v", s.Resume, err)
	return ""
}
