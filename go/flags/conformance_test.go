package flags_test

import (
	"context"
	"encoding/json/v2"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"seroni.logres.io/go/flags"
)

type conformanceFile struct {
	KeyCases       []keyCase       `json:"keyCases"`
	EnumValueCases []enumValueCase `json:"enumValueCases"`
	EvalCases      []evalCase      `json:"evalCases"`
	ExposedCases   []exposedCase   `json:"exposedCases"`
}

type keyCase struct {
	Key   string `json:"key"`
	Valid bool   `json:"valid"`
}

type enumValueCase struct {
	Value string `json:"value"`
	Valid bool   `json:"valid"`
}

type flagDefJSON struct {
	Key            string   `json:"key"`
	ValueType      string   `json:"valueType"`
	AllowedValues  []string `json:"allowedValues"`
	DefaultValue   any      `json:"defaultValue"`
	ExposeToClient bool     `json:"exposeToClient"`
}

func (f flagDefJSON) toDefinition(t *testing.T) flags.Definition {
	t.Helper()
	vt, ok := flags.ParseValueType(f.ValueType)
	if !ok {
		t.Fatalf("invalid valueType %q", f.ValueType)
	}
	d := flags.Definition{
		Key:            f.Key,
		ValueType:      vt,
		AllowedValues:  f.AllowedValues,
		Lifecycle:      flags.LifecycleRelease,
		Governance:     flags.GovernanceOperatorsOnly,
		ExposeToClient: f.ExposeToClient,
	}
	switch vt {
	case flags.ValueBool:
		b, ok := f.DefaultValue.(bool)
		if !ok {
			t.Fatalf("flag %q bool default is %T", f.Key, f.DefaultValue)
		}
		d.DefaultBool = b
	case flags.ValueEnum:
		s, ok := f.DefaultValue.(string)
		if !ok {
			t.Fatalf("flag %q enum default is %T", f.Key, f.DefaultValue)
		}
		d.DefaultEnum = s
	}
	if err := d.Validate(); err != nil {
		t.Fatalf("invalid test flag %q: %v", f.Key, err)
	}
	return d
}

type evalExpect struct {
	Value  any    `json:"value"`
	Reason string `json:"reason"`
	RuleID string `json:"ruleId"`
}

type evalCase struct {
	Name    string            `json:"name"`
	Flag    flagDefJSON       `json:"flag"`
	State   *flags.FlagState  `json:"state"`
	EvalCtx flags.EvalContext `json:"evalCtx"`
	Expect  evalExpect        `json:"expect"`
}

type exposedCase struct {
	Name     string            `json:"name"`
	Flags    []flagDefJSON     `json:"flags"`
	Snapshot flags.Snapshot    `json:"snapshot"`
	EvalCtx  flags.EvalContext `json:"evalCtx"`
	Expect   map[string]any    `json:"expect"`
}

type staticSource struct {
	snap flags.Snapshot
}

func (s staticSource) Load(_ context.Context, since string) (flags.Snapshot, bool, error) {
	if since != "" && since == s.snap.Revision {
		return flags.Snapshot{}, false, nil
	}
	return s.snap, true, nil
}

func (staticSource) Watch(_ context.Context, _ func()) error { return flags.ErrWatchUnsupported }

func TestFlagsConformanceVectors(t *testing.T) {
	path := filepath.Join("..", "..", "conformance", "flags", "evaluation.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read conformance vectors: %v", err)
	}
	var doc conformanceFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse conformance vectors: %v", err)
	}

	for _, kc := range doc.KeyCases {
		if got := flags.IsValidKey(kc.Key); got != kc.Valid {
			t.Errorf("IsValidKey(%q) = %v, want %v", kc.Key, got, kc.Valid)
		}
	}
	for _, vc := range doc.EnumValueCases {
		if got := flags.IsValidEnumValue(vc.Value); got != vc.Valid {
			t.Errorf("IsValidEnumValue(%q) = %v, want %v", vc.Value, got, vc.Valid)
		}
	}

	for _, tc := range doc.EvalCases {
		t.Run(tc.Name, func(t *testing.T) {
			def := tc.Flag.toDefinition(t)
			got := flags.EvaluateAny(def, tc.State, tc.EvalCtx)
			if !reflect.DeepEqual(got.Value, tc.Expect.Value) {
				t.Errorf("value = %#v (%T), want %#v (%T)", got.Value, got.Value, tc.Expect.Value, tc.Expect.Value)
			}
			if string(got.Reason) != tc.Expect.Reason {
				t.Errorf("reason = %q, want %q", got.Reason, tc.Expect.Reason)
			}
			if got.RuleID != tc.Expect.RuleID {
				t.Errorf("ruleId = %q, want %q", got.RuleID, tc.Expect.RuleID)
			}
		})
	}

	for _, ec := range doc.ExposedCases {
		t.Run(ec.Name, func(t *testing.T) {
			defs := make([]flags.Definition, len(ec.Flags))
			for i, f := range ec.Flags {
				defs[i] = f.toDefinition(t)
			}
			ev, err := flags.New(defs, staticSource{snap: ec.Snapshot})
			if err != nil {
				t.Fatalf("flags.New: %v", err)
			}
			if err := ev.Refresh(t.Context()); err != nil {
				t.Fatalf("Refresh: %v", err)
			}
			got := ev.EvaluateClientExposed(ec.EvalCtx)
			if got.Revision != ec.Snapshot.Revision {
				t.Errorf("revision = %q, want %q", got.Revision, ec.Snapshot.Revision)
			}
			if !reflect.DeepEqual(got.Flags, ec.Expect) {
				t.Errorf("exposed flags = %#v, want %#v", got.Flags, ec.Expect)
			}
		})
	}
}
