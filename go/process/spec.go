package process

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// Wildcard source states used in trigger declarations.
const (
	FromStart     = "*"
	FromAnyActive = "ANY_ACTIVE"
)

// Stage defines one business-facing progress milestone.
type Stage struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

// StateTimeout defines a durable timeout on a non-terminal state.
type StateTimeout struct {
	After time.Duration
	To    string
	Label string
}

// StateDef declares one state in a Process Manager.
type StateDef struct {
	Name     string
	Stage    string
	Terminal bool
	Outcome  TerminalOutcome
	Timeout  *StateTimeout
}

// CorrelationDef extracts a correlation key from an event payload via JSONPath.
type CorrelationDef struct {
	Key  string `json:"key"`
	Path string `json:"path"`
}

// BarrierDef declares a join barrier firing once all RequireAll flags are set.
type BarrierDef struct {
	State      string
	RequireAll []string
	To         string
	Label      string
}

// DispatchTarget declares one outgoing DispatchJob code and connection.
type DispatchTarget struct {
	Code       string `json:"code"`
	Connection string `json:"connection,omitempty"`
	Pool       string `json:"pool,omitempty"`
}

type triggerEntry[S any] struct {
	eventType          string
	from               []string
	whenMissing        WhenMissing
	deferMaxWait       time.Duration
	correlate          []CorrelationDef
	allowedNextStates  []string
	emitsDispatchCodes []string
	invoke             func(ctx context.Context, inst TypedInstance[S], rawEvent json.RawMessage) (*Decision[S], error)
}

// Definition is an immutable, validated Process Manager specification.
type Definition interface {
	Code() string
	Name() string
	Description() string
	ScenarioCode() string
	Mermaid() string
	GraphJSON() (json.RawMessage, error)
	HandleDecision(ctx context.Context, req DecisionRequest) (DecisionResponse, error)
}

// Spec is a strongly-typed Process Manager specification for state type S.
type Spec[S any] struct {
	code            string
	name            string
	description     string
	scenarioCode    string
	availability    string
	clientCodes     []string
	initialState    string
	stages          []Stage
	states          map[string]StateDef
	triggers        []triggerEntry[S]
	barriers        []BarrierDef
	dispatchTargets []DispatchTarget
	mermaid         string
}

// Code returns the Process Manager's unique code.
func (s *Spec[S]) Code() string { return s.code }

// Name returns the human-readable name.
func (s *Spec[S]) Name() string { return s.name }

// Description returns the description.
func (s *Spec[S]) Description() string { return s.description }

// ScenarioCode returns the associated scenario code, if any.
func (s *Spec[S]) ScenarioCode() string { return s.scenarioCode }

// Mermaid returns the generated Mermaid state diagram.
func (s *Spec[S]) Mermaid() string { return s.mermaid }

// HandleDecision evaluates one incoming DecisionRequest against the matching typed Go handler.
func (s *Spec[S]) HandleDecision(ctx context.Context, req DecisionRequest) (DecisionResponse, error) {
	evType := req.Trigger.EventType
	if evType == "" {
		return DecisionResponse{Outcome: DecisionNoOp}, nil
	}
	var match *triggerEntry[S]
	var anyFallback *triggerEntry[S]
	for i := range s.triggers {
		tr := &s.triggers[i]
		if tr.eventType != evType {
			continue
		}
		if req.Instance.IsNew && slices.Contains(tr.from, FromStart) {
			match = tr
			break
		}
		if slices.Contains(tr.from, req.Instance.State) {
			match = tr
			break
		}
		if slices.Contains(tr.from, FromAnyActive) && anyFallback == nil {
			anyFallback = tr
		}
	}
	if match == nil {
		match = anyFallback
	}
	if match == nil {
		return DecisionResponse{Outcome: DecisionNoOp}, nil
	}
	var stateData S
	if len(req.Instance.Data) > 0 && string(req.Instance.Data) != "null" {
		if err := json.Unmarshal(req.Instance.Data, &stateData); err != nil {
			return DecisionResponse{}, fmt.Errorf("decode process state: %w", err)
		}
	}
	dec, err := match.invoke(ctx, TypedInstance[S]{Raw: req.Instance, Data: stateData}, req.Trigger.Data)
	if err != nil {
		return DecisionResponse{}, err
	}
	if dec == nil {
		return DecisionResponse{Outcome: DecisionNoOp}, nil
	}
	return dec.ToResponse()
}

// GraphJSON exports the canonical Process Graph JSON matching the platform contract.
func (s *Spec[S]) GraphJSON() (json.RawMessage, error) {
	statesMap := make(map[string]any, len(s.states))
	for name, sd := range s.states {
		m := map[string]any{}
		if sd.Stage != "" {
			m["stage"] = sd.Stage
		}
		if sd.Terminal {
			m["terminal"] = true
			m["outcome"] = string(sd.Outcome)
		}
		if sd.Timeout != nil {
			tm := map[string]any{"after": formatDuration(sd.Timeout.After), "to": sd.Timeout.To}
			if sd.Timeout.Label != "" {
				tm["label"] = sd.Timeout.Label
			}
			m["timeout"] = tm
		}
		statesMap[name] = m
	}
	trigs := make([]map[string]any, 0, len(s.triggers))
	for _, tr := range s.triggers {
		tm := map[string]any{
			"eventType":         tr.eventType,
			"from":              tr.from,
			"whenMissing":       string(tr.whenMissing),
			"correlate":         tr.correlate,
			"mode":              "REMOTE_HTTP",
			"allowedNextStates": tr.allowedNextStates,
		}
		if tr.deferMaxWait > 0 {
			tm["deferMaxWait"] = formatDuration(tr.deferMaxWait)
		}
		if len(tr.emitsDispatchCodes) > 0 {
			tm["emitsDispatchCodes"] = tr.emitsDispatchCodes
		}
		trigs = append(trigs, tm)
	}
	barriers := make([]map[string]any, 0, len(s.barriers))
	for _, b := range s.barriers {
		bm := map[string]any{"state": b.State, "requireAll": b.RequireAll, "to": b.To}
		if b.Label != "" {
			bm["label"] = b.Label
		}
		barriers = append(barriers, bm)
	}
	g := map[string]any{
		"schemaVersion": 1,
		"code":          s.code,
		"name":          s.name,
		"availability":  s.availability,
		"initialState":  s.initialState,
		"states":        statesMap,
		"triggers":      trigs,
	}
	if s.description != "" {
		g["description"] = s.description
	}
	if s.scenarioCode != "" {
		g["scenarioCode"] = s.scenarioCode
	}
	if len(s.clientCodes) > 0 {
		g["clientCodes"] = s.clientCodes
	}
	if len(s.stages) > 0 {
		g["stages"] = s.stages
	}
	if len(barriers) > 0 {
		g["barriers"] = barriers
	}
	if len(s.dispatchTargets) > 0 {
		g["dispatchTargets"] = s.dispatchTargets
	}
	b, err := json.Marshal(g)
	return b, err
}

// Builder constructs a validated Spec[S].
type Builder[S any] struct {
	spec *Spec[S]
}

// Define starts building a new Process Manager specification for state type S.
func Define[S any](code string) *Builder[S] {
	return &Builder[S]{
		spec: &Spec[S]{
			code:         code,
			availability: "GLOBAL",
			states:       map[string]StateDef{},
		},
	}
}

// Name sets the Process Manager display name.
func (b *Builder[S]) Name(name string) *Builder[S] { b.spec.name = name; return b }

// Description sets the Process Manager description.
func (b *Builder[S]) Description(desc string) *Builder[S] { b.spec.description = desc; return b }

// Scenario associates the Process Manager with a scenario code.
func (b *Builder[S]) Scenario(scenarioCode string) *Builder[S] {
	b.spec.scenarioCode = scenarioCode
	return b
}

// InitialState sets the starting state for new instances.
func (b *Builder[S]) InitialState(state string) *Builder[S] { b.spec.initialState = state; return b }

// Stage appends a business-facing progress milestone.
func (b *Builder[S]) Stage(key, label string) *Builder[S] {
	b.spec.stages = append(b.spec.stages, Stage{Key: key, Label: label})
	return b
}

// ClientScoped restricts the Process Manager to the named client codes.
func (b *Builder[S]) ClientScoped(codes ...string) *Builder[S] {
	b.spec.availability = "CLIENT_SCOPED"
	b.spec.clientCodes = append(b.spec.clientCodes, codes...)
	return b
}

// DispatchTarget declares an outgoing DispatchJob code and connection.
func (b *Builder[S]) DispatchTarget(code, conn string) *Builder[S] {
	b.spec.dispatchTargets = append(b.spec.dispatchTargets, DispatchTarget{Code: code, Connection: conn})
	return b
}

// State declares a non-terminal state belonging to stage with an optional timeout.
func (b *Builder[S]) State(name string, stage string, timeout *StateTimeout) *Builder[S] {
	b.spec.states[name] = StateDef{Name: name, Stage: stage, Timeout: timeout}
	return b
}

// Terminal declares a terminal state with the given outcome.
func (b *Builder[S]) Terminal(name string, outcome TerminalOutcome) *Builder[S] {
	b.spec.states[name] = StateDef{Name: name, Terminal: true, Outcome: outcome}
	return b
}

// Barrier declares a join barrier that transitions once every flag in requireAll is set.
func (b *Builder[S]) Barrier(state string, requireAll []string, to, label string) *Builder[S] {
	b.spec.barriers = append(b.spec.barriers, BarrierDef{State: state, RequireAll: slices.Clone(requireAll), To: to, Label: label})
	return b
}

// TriggerConfig configures an event trigger on Builder[S].
type TriggerConfig struct {
	From               []string
	WhenMissing        WhenMissing
	DeferMaxWait       time.Duration
	Correlate          []CorrelationDef
	AllowedNextStates  []string
	EmitsDispatchCodes []string
}

// OnEvent registers a strongly-typed event handler on b.
func OnEvent[S any, E any](b *Builder[S], eventType string, cfg TriggerConfig, fn func(ctx context.Context, inst TypedInstance[S], ev E) (*Decision[S], error)) *Builder[S] {
	from := slices.Clone(cfg.From)
	if cfg.WhenMissing == StartIfMissing && !slices.Contains(from, FromStart) {
		from = append(from, FromStart)
	}
	wm := cfg.WhenMissing
	if wm == "" {
		wm = IgnoreIfMissing
	}
	b.spec.triggers = append(b.spec.triggers, triggerEntry[S]{
		eventType:          eventType,
		from:               from,
		whenMissing:        wm,
		deferMaxWait:       cfg.DeferMaxWait,
		correlate:          slices.Clone(cfg.Correlate),
		allowedNextStates:  slices.Clone(cfg.AllowedNextStates),
		emitsDispatchCodes: slices.Clone(cfg.EmitsDispatchCodes),
		invoke: func(ctx context.Context, inst TypedInstance[S], rawEvent json.RawMessage) (*Decision[S], error) {
			var ev E
			if len(rawEvent) > 0 && string(rawEvent) != "null" {
				if err := json.Unmarshal(rawEvent, &ev); err != nil {
					return nil, fmt.Errorf("decode event %s: %w", eventType, err)
				}
			}
			return fn(ctx, inst, ev)
		},
	})
	return b
}

// Build validates the graph, generates deterministic Mermaid, and returns the immutable Spec[S].
func (b *Builder[S]) Build() (*Spec[S], error) {
	s := b.spec
	var errs []string
	if len(strings.Split(s.code, ":")) != 3 {
		errs = append(errs, "code must have 3 colon-separated segments")
	}
	if strings.TrimSpace(s.name) == "" {
		errs = append(errs, "name is required")
	}
	initSpec, ok := s.states[s.initialState]
	if !ok {
		errs = append(errs, fmt.Sprintf("initialState %q not declared", s.initialState))
	} else if initSpec.Terminal {
		errs = append(errs, fmt.Sprintf("initialState %q cannot be terminal", s.initialState))
	}
	hasTerminal := false
	adj := map[string][]string{}
	for name, sd := range s.states {
		if sd.Terminal {
			hasTerminal = true
		} else if sd.Timeout != nil {
			if _, ok := s.states[sd.Timeout.To]; !ok {
				errs = append(errs, fmt.Sprintf("timeout target %q not found", sd.Timeout.To))
			} else {
				adj[name] = append(adj[name], sd.Timeout.To)
			}
		}
	}
	if !hasTerminal {
		errs = append(errs, "at least one terminal state is required")
	}
	hasStarter := false
	for _, tr := range s.triggers {
		if tr.whenMissing == StartIfMissing {
			hasStarter = true
		}
		if len(tr.correlate) == 0 {
			errs = append(errs, fmt.Sprintf("trigger %s requires correlation extractors", tr.eventType))
		}
		var fromExp []string
		for _, f := range tr.from {
			switch f {
			case FromStart:
				fromExp = append(fromExp, s.initialState)
			case FromAnyActive:
				for n, sd := range s.states {
					if !sd.Terminal {
						fromExp = append(fromExp, n)
					}
				}
			default:
				if _, ok := s.states[f]; !ok {
					errs = append(errs, fmt.Sprintf("unknown from state %q", f))
				} else {
					fromExp = append(fromExp, f)
				}
			}
		}
		for _, ns := range tr.allowedNextStates {
			if _, ok := s.states[ns]; !ok {
				errs = append(errs, fmt.Sprintf("unknown nextState %q", ns))
			} else {
				for _, fs := range fromExp {
					adj[fs] = append(adj[fs], ns)
				}
			}
		}
	}
	if !hasStarter {
		errs = append(errs, "at least one trigger must use StartIfMissing")
	}
	for _, bar := range s.barriers {
		if _, ok := s.states[bar.State]; !ok {
			errs = append(errs, fmt.Sprintf("barrier state %q not found", bar.State))
		}
		if _, ok := s.states[bar.To]; !ok {
			errs = append(errs, fmt.Sprintf("barrier target %q not found", bar.To))
		} else {
			adj[bar.State] = append(adj[bar.State], bar.To)
		}
	}
	if len(errs) == 0 {
		visited := map[string]bool{s.initialState: true}
		q := []string{s.initialState}
		for len(q) > 0 {
			cur := q[0]
			q = q[1:]
			for _, nxt := range adj[cur] {
				if !visited[nxt] {
					visited[nxt] = true
					q = append(q, nxt)
				}
			}
		}
		var unreach []string
		for n := range s.states {
			if !visited[n] {
				unreach = append(unreach, n)
			}
		}
		slices.Sort(unreach)
		if len(unreach) > 0 {
			errs = append(errs, "unreachable states: "+strings.Join(unreach, ", "))
		}
	}
	if len(errs) > 0 {
		return nil, errors.New("invalid process spec: " + strings.Join(errs, "; "))
	}
	s.mermaid = generateMermaid(s)
	return s, nil
}

func generateMermaid[S any](s *Spec[S]) string {
	var b strings.Builder
	b.WriteString("stateDiagram-v2\n")
	var startEdges []string
	for _, tr := range s.triggers {
		if tr.whenMissing != StartIfMissing {
			continue
		}
		lbl := formatTrigLabel(tr)
		for _, to := range tr.allowedNextStates {
			startEdges = append(startEdges, fmt.Sprintf("    [*] --> %s : %s\n", mid(to), lbl))
		}
	}
	slices.Sort(startEdges)
	for _, l := range slices.Compact(startEdges) {
		b.WriteString(l)
	}
	var edges []string
	for _, tr := range s.triggers {
		lbl := formatTrigLabel(tr)
		for _, f := range tr.from {
			if f == FromStart || f == FromAnyActive {
				continue
			}
			for _, to := range tr.allowedNextStates {
				edges = append(edges, fmt.Sprintf("    %s --> %s : %s\n", mid(f), mid(to), lbl))
			}
		}
	}
	for _, bar := range s.barriers {
		lbl := bar.Label
		if lbl == "" {
			fl := slices.Clone(bar.RequireAll)
			slices.Sort(fl)
			lbl = "all(" + strings.Join(fl, ", ") + ")"
		}
		edges = append(edges, fmt.Sprintf("    %s --> %s : %s\n", mid(bar.State), mid(bar.To), sanitizeLbl(lbl)))
	}
	names := make([]string, 0, len(s.states))
	for n := range s.states {
		names = append(names, n)
	}
	slices.Sort(names)
	for _, n := range names {
		sd := s.states[n]
		if sd.Timeout != nil {
			lbl := sd.Timeout.Label
			if lbl == "" {
				lbl = "timeout " + formatDuration(sd.Timeout.After)
			}
			edges = append(edges, fmt.Sprintf("    %s --> %s : %s\n", mid(n), mid(sd.Timeout.To), sanitizeLbl(lbl)))
		}
	}
	slices.Sort(edges)
	for _, l := range slices.Compact(edges) {
		b.WriteString(l)
	}
	for _, n := range names {
		if s.states[n].Terminal {
			fmt.Fprintf(&b, "    %s --> [*]\n", mid(n))
		}
	}
	return b.String()
}

func formatTrigLabel[S any](tr triggerEntry[S]) string {
	lbl := strings.ReplaceAll(tr.eventType, ":", "∶")
	if len(tr.emitsDispatchCodes) > 0 {
		jobs := slices.Clone(tr.emitsDispatchCodes)
		slices.Sort(jobs)
		for i := range jobs {
			jobs[i] = strings.ReplaceAll(jobs[i], ":", "∶")
		}
		lbl += " / dispatch " + strings.Join(jobs, ", ")
	}
	return sanitizeLbl(lbl)
}

func mid(s string) string { return strings.ReplaceAll(s, "-", "_") }

func sanitizeLbl(s string) string {
	s = strings.ReplaceAll(s, "-->", " to ")
	s = strings.ReplaceAll(s, "->", " to ")
	s = strings.ReplaceAll(s, ":", "∶")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.TrimSpace(s)
}

// Registry holds all Process Managers declared in a Go service.
type Registry struct {
	defs map[string]Definition
}

// NewRegistry returns an empty Process Manager registry.
func NewRegistry() *Registry { return &Registry{defs: map[string]Definition{}} }

// Register adds a Process Manager definition to the registry, rejecting duplicate codes.
func (r *Registry) Register(d Definition) error {
	if _, dup := r.defs[d.Code()]; dup {
		return fmt.Errorf("duplicate process manager %q", d.Code())
	}
	r.defs[d.Code()] = d
	return nil
}

// Get returns the Process Manager registered under code, if present.
func (r *Registry) Get(code string) (Definition, bool) {
	d, ok := r.defs[code]
	return d, ok
}

// Definitions returns all registered Process Manager definitions sorted by code.
func (r *Registry) Definitions() []Definition {
	codes := make([]string, 0, len(r.defs))
	for c := range r.defs {
		codes = append(codes, c)
	}
	slices.Sort(codes)
	out := make([]Definition, 0, len(codes))
	for _, c := range codes {
		out = append(out, r.defs[c])
	}
	return out
}
