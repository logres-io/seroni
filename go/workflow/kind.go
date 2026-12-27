package workflow

import (
	"cmp"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
)

// StateName identifies one state in a workflow's state machine: [a-z][a-z0-9-]{0,62}.
type StateName string

// StateKind classifies how a state executes.
type StateKind string

const (
	// StateKindTx executes inside a PostgreSQL transaction (s.Tx()), committing local DB and outbox
	// work atomically with the workflow state transition.
	StateKindTx StateKind = "TX"
	// StateKindExternal executes outside any DB transaction (network / third-party API calls) with a
	// deterministic idempotency key, retry/backoff, timeout, and optional compensation target.
	StateKindExternal StateKind = "EXTERNAL"
	// StateKindWait suspends the run waiting for one or more external signal tokens and an optional
	// timeout.
	StateKindWait StateKind = "WAIT"
)

// Defaults and bounds for a workflow kind's limits.
const (
	DefaultMaxActivePerClient = 100
	MinMaxActivePerClient     = 1
	MaxMaxActivePerClient     = 10_000

	DefaultMaxTransitions = 256
	MinMaxTransitions     = 1
	MaxMaxTransitions     = 10_000

	MaxDefaultTimeout = 365 * 24 * time.Hour

	DefaultStepRetries = 3
	MaxStepRetries     = 20
	DefaultStepTimeout = 30 * time.Second
	MaxStepTimeout     = 5 * time.Minute
)

var (
	namePattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
	attrNamePat = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,62}$`)
)

// Stage is one business-facing milestone shown in user progress UIs (kit.WorkflowProgress).
// Multiple technical states can share one Stage key via [StageOf].
type Stage struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

// NewStage constructs a business-facing milestone stage.
func NewStage(key, label string) Stage { return Stage{Key: key, Label: label} }

// Token is a typed wait/signal channel template. Call [Token.For] with a business entity key to
// produce a concrete [TokenRef] scoped at runtime to the run's client.
type Token[T any] struct {
	prefix string
}

// NewToken declares a typed signal token template with prefix (e.g., "expense-decision").
func NewToken[T any](prefix string) Token[T] {
	return Token[T]{prefix: prefix}
}

// For binds the token template to a concrete key (e.g., entity id), yielding "prefix:key".
func (t Token[T]) For(key string) TokenRef[T] {
	if key == "" {
		return TokenRef[T]{raw: t.prefix}
	}
	return TokenRef[T]{raw: t.prefix + ":" + key}
}

// TokenRef is a concrete typed signal token identifying a wait channel within one client.
type TokenRef[T any] struct {
	raw string
}

// Raw returns the concrete token string (unique within a client for active runs).
func (r TokenRef[T]) Raw() string { return r.raw }

func (r TokenRef[T]) tokenRef() {}

// AnyTokenRef is a [TokenRef] of any payload type, for [ClaimTokens].
type AnyTokenRef interface {
	Raw() string
	tokenRef()
}

// RawToken creates an untyped-prefix concrete token carrying type T.
func RawToken[T any](token string) TokenRef[T] { return TokenRef[T]{raw: token} }

// Kind declares one workflow type with input I, durable state data D, and terminal output O.
type Kind[I, D, O any] struct {
	spec *kindSpec
}

type kindSpec struct {
	name              string
	description       string
	version           int
	initial           StateName
	maxActive         int
	maxTransitions    int
	defaultTimeout    time.Duration
	purgeWhenFinished bool
	stages            []Stage
	allowManualSignal bool
}

// KindOption configures [NewKind].
type KindOption func(*kindSpec)

// Description sets the human-readable description synced to the platform Process catalog.
func Description(d string) KindOption { return func(s *kindSpec) { s.description = d } }

// Version sets the positive integer version recorded on every new run (default 1).
func Version(v int) KindOption { return func(s *kindSpec) { s.version = v } }

// InitialState sets the entry state of the workflow (required).
func InitialState(state StateName) KindOption { return func(s *kindSpec) { s.initial = state } }

// MaxActivePerClient sets how many active runs of this workflow one client may have at once
// (default 100, range 1..10,000).
func MaxActivePerClient(n int) KindOption { return func(s *kindSpec) { s.maxActive = n } }

// MaxTransitions caps committed transitions per run to guard against accidental infinite loops
// (default 256, range 1..10,000).
func MaxTransitions(n int) KindOption { return func(s *kindSpec) { s.maxTransitions = n } }

// DefaultTimeout sets an optional overall run deadline (0 means none; max 365 days).
func DefaultTimeout(d time.Duration) KindOption { return func(s *kindSpec) { s.defaultTimeout = d } }

// PurgeWhenFinished wipes input, data, output, resume payloads and transition details as soon as a
// run reaches a terminal state, retaining metadata, attributes and timestamps.
func PurgeWhenFinished() KindOption { return func(s *kindSpec) { s.purgeWhenFinished = true } }

// Stages declares ordered business-facing progress milestones for kit.WorkflowProgress.
func Stages(stages ...Stage) KindOption {
	return func(s *kindSpec) { s.stages = append(s.stages, stages...) }
}

// AllowOperatorSignal allows operators holding {app}:admin:workflows:signal to manually deliver a
// signal payload to a waiting run of this kind (disabled by default).
func AllowOperatorSignal() KindOption { return func(s *kindSpec) { s.allowManualSignal = true } }

// NewKind declares a workflow kind once in code. Invalid declarations are reported at [Register]
// and [Declared.Build], never by panicking during package init.
func NewKind[I, D, O any](name string, opts ...KindOption) Kind[I, D, O] {
	s := &kindSpec{
		name:           name,
		version:        1,
		maxActive:      DefaultMaxActivePerClient,
		maxTransitions: DefaultMaxTransitions,
	}
	for _, o := range opts {
		o(s)
	}
	return Kind[I, D, O]{spec: s}
}

// Name returns the workflow kind's stable code.
func (k Kind[I, D, O]) Name() string {
	if k.spec == nil {
		return ""
	}
	return k.spec.name
}

// ---- Transitions & errors ----------------------------------------------------------------------

type transitionKind int

const (
	transGoto transitionKind = iota + 1
	transSleep
	transComplete
	transFail
)

// Transition is the sealed outcome returned by a state handler. Construct one with [Goto], [Sleep],
// [SleepUntil], [Complete], or [Fail].
type Transition[D any] struct {
	kind       transitionKind
	next       StateName
	sleepFor   time.Duration
	sleepUntil time.Time
	data       D
	output     any
	hasOutput  bool
	errorCode  string
	errorMsg   string
	attrs      map[string]string
	events     []event.Event
}

// Goto advances immediately to nextState with updated durable data.
func Goto[D any](nextState StateName, data D) Transition[D] {
	return Transition[D]{kind: transGoto, next: nextState, data: data}
}

// Sleep suspends the run for duration d, then enters nextState with updated data.
func Sleep[D any](d time.Duration, nextState StateName, data D) Transition[D] {
	return Transition[D]{kind: transSleep, sleepFor: d, next: nextState, data: data}
}

// SleepUntil suspends the run until instant at, then enters nextState with updated data.
func SleepUntil[D any](at time.Time, nextState StateName, data D) Transition[D] {
	return Transition[D]{kind: transSleep, sleepUntil: at, next: nextState, data: data}
}

// Complete ends the run as COMPLETED with output and final data. The output is not checked
// against the kind's output type here; [Kind.Complete] checks it when the code compiles.
func Complete[D any](output any, data D) Transition[D] {
	return Transition[D]{kind: transComplete, output: output, hasOutput: true, data: data}
}

// Complete ends a run of this kind as COMPLETED with its output and final data. It is
// [Complete] with the output's type checked against the kind's O, which the package function
// cannot know: prefer it wherever the kind is in reach.
func (k Kind[I, D, O]) Complete(output O, data D) Transition[D] {
	return Complete(output, data)
}

// Fail ends the run as FAILED with a stable error code and reader-safe message (keep PII out).
func Fail[D any](code, message string, data D) Transition[D] {
	return Transition[D]{kind: transFail, errorCode: code, errorMsg: message, data: data}
}

// WithAttr updates a searchable run attribute atomically with this transition. Keep values short
// and free of sensitive data.
func (t Transition[D]) WithAttr(name, value string) Transition[D] {
	if t.attrs == nil {
		t.attrs = map[string]string{}
	}
	t.attrs[name] = value
	return t
}

// WithEvent emits a domain event to the outbox in the transition's transaction.
func (t Transition[D]) WithEvent(ev event.Event) Transition[D] {
	t.events = append(t.events, ev)
	return t
}

// retryAfterError overrides a state's retry backoff (e.g., for HTTP 429 Retry-After).
type retryAfterError struct {
	delay time.Duration
	err   error
}

func (e *retryAfterError) Error() string { return e.err.Error() }
func (e *retryAfterError) Unwrap() error { return e.err }

// RetryAfter wraps err so the engine waits delay before the next attempt (still counts toward the
// state's max attempts).
func RetryAfter(delay time.Duration, err error) error {
	if err == nil {
		return nil
	}
	return &retryAfterError{delay: delay, err: err}
}

// fatalError skips remaining retries on a state and triggers OnPermanentFailure or FAILED.
type fatalError struct {
	code string
	err  error
}

func (e *fatalError) Error() string { return e.err.Error() }
func (e *fatalError) Unwrap() error { return e.err }

// Fatal marks err as permanent so the state is not retried.
func Fatal(code string, err error) error {
	if err == nil {
		return nil
	}
	return &fatalError{code: code, err: err}
}

// LastError describes a permanent failure passed into an OnPermanentFailure compensation state.
type LastError struct {
	State   StateName `json:"state"`
	Code    string    `json:"code"`
	Message string    `json:"message"`
}

// ---- Handler contexts --------------------------------------------------------------------------

// RunMeta carries read-only facts about the executing workflow run.
type RunMeta struct {
	id          string
	workflow    string
	version     int
	state       StateName
	startedBy   string
	transitions int
	now         time.Time
	createdAt   time.Time
	pinnedFlags map[string]any
	lastError   *LastError
	attributes  map[string]string
}

// ID returns the run's id (wfr_<TSID>).
func (m RunMeta) ID() string { return m.id }

// Workflow returns the workflow kind's name.
func (m RunMeta) Workflow() string { return m.workflow }

// Version returns the workflow version pinned when the run started.
func (m RunMeta) Version() int { return m.version }

// State returns the name of the state currently executing.
func (m RunMeta) State() StateName { return m.state }

// StartedBy returns the principal id that started the run (empty if none); it is a fact, not an
// identity.
func (m RunMeta) StartedBy() string { return m.startedBy }

// Transitions returns how many transitions have committed before this execution.
func (m RunMeta) Transitions() int { return m.transitions }

// Now returns the current instant from the application's injected clock. Always prefer s.Now()
// over time.Now() inside workflow handlers.
func (m RunMeta) Now() time.Time { return m.now }

// CreatedAt returns when the run was started.
func (m RunMeta) CreatedAt() time.Time { return m.createdAt }

// LastError returns the preceding permanent failure when entering an OnPermanentFailure
// compensation state, or nil otherwise.
func (m RunMeta) LastError() *LastError { return m.lastError }

// Attr returns the current value of a searchable run attribute.
func (m RunMeta) Attr(name string) (string, bool) {
	v, ok := m.attributes[name]
	return v, ok
}

// PinnedBool reads a boolean feature flag pinned at workflow start; returns def if not pinned.
func (m RunMeta) PinnedBool(f flags.BoolFlag, def bool) bool {
	if raw, ok := m.pinnedFlags[f.Key()]; ok {
		if b, ok := raw.(bool); ok {
			return b
		}
	}
	return def
}

// PinnedEnum reads an enum feature flag pinned at workflow start; returns def if not pinned.
func PinnedEnum[T ~string](m RunMeta, f flags.EnumFlag[T], def T) T {
	if raw, ok := m.pinnedFlags[f.Key()]; ok {
		if s, ok := raw.(string); ok {
			return T(s)
		}
	}
	return def
}

// TxContext is passed to a [TxState] handler. All writes through Tx commit atomically with the
// workflow transition and next wake-up dispatch job.
type TxContext[D any] struct {
	RunMeta
	ctx  context.Context
	cx   fw.Context
	tx   *database.Tx
	Data D
}

// Ctx returns the request/delivery context carrying the active trace span.
func (c *TxContext[D]) Ctx() context.Context { return c.ctx }

// AppContext returns the delivery's FlowCatalyst Context (service principal for the run's client).
func (c *TxContext[D]) AppContext() fw.Context { return c.cx }

// Tx returns the open PostgreSQL transaction shared with the workflow transition commit.
func (c *TxContext[D]) Tx() *database.Tx { return c.tx }

// ExternalContext is passed to an [ExternalState] handler. It runs outside any DB transaction so
// network calls never hold database connections open.
type ExternalContext[D any] struct {
	RunMeta
	ctx         context.Context
	cx          fw.Context
	attempt     int
	maxAttempts int
	Data        D
}

// Ctx returns the context bounded by the state's StepTimeout.
func (c *ExternalContext[D]) Ctx() context.Context { return c.ctx }

// AppContext returns the delivery's FlowCatalyst Context.
func (c *ExternalContext[D]) AppContext() fw.Context { return c.cx }

// Attempt returns the 1-based attempt number of this external state execution.
func (c *ExternalContext[D]) Attempt() int { return c.attempt }

// MaxAttempts returns the configured maximum attempts for this state.
func (c *ExternalContext[D]) MaxAttempts() int { return c.maxAttempts }

// IdempotencyKey returns a deterministic idempotency key for external APIs:
// "{run_id}:{state}:{transitions}", the count as it was at the first attempt, so every attempt of
// one entry into the state gives the same key and a later entry into the same state gives another.
// Each failed attempt adds a RETRY row and raises the run's count by one, so the attempts before
// this one are taken off.
func (c *ExternalContext[D]) IdempotencyKey() string {
	return c.id + ":" + string(c.state) + ":" + strconv.Itoa(c.transitions-(c.attempt-1))
}

// SignalContext is passed to a WaitState signal handler inside the wait-resolution transaction.
type SignalContext[D any] struct {
	RunMeta
	ctx       context.Context
	cx        fw.Context
	tx        *database.Tx
	token     string
	resumedBy string
	Data      D
}

// Ctx returns the delivery context.
func (c *SignalContext[D]) Ctx() context.Context { return c.ctx }

// AppContext returns the delivery's FlowCatalyst Context.
func (c *SignalContext[D]) AppContext() fw.Context { return c.cx }

// Tx returns the open PostgreSQL transaction.
func (c *SignalContext[D]) Tx() *database.Tx { return c.tx }

// Token returns the concrete token that received the signal.
func (c *SignalContext[D]) Token() string { return c.token }

// ResumedBy returns the principal id that submitted the resume (empty for external webhooks).
func (c *SignalContext[D]) ResumedBy() string { return c.resumedBy }

// WaitMeta attaches optional business-inbox metadata to a waiting state (used by [Workflows.PendingWaits]).
type WaitMeta struct {
	AssigneeRole      string
	AssigneePrincipal string
	Label             string
}

type waitBranch[D any] struct {
	token   string
	meta    WaitMeta
	handler func(s *SignalContext[D], raw jsontext.Value) (Transition[D], error)
}

// WaitSpec declares what signals and optional timeout a [WaitState] waits for.
type WaitSpec[D any] struct {
	branches      []waitBranch[D]
	hasTimeout    bool
	timeoutAfter  time.Duration
	timeoutAt     time.Time
	timeoutTarget StateName
	timeoutData   func(D) D
	keepTokens    bool
}

// NewWait creates an empty WaitSpec; chain [OnSignal] / [WithTimeout] / [WithTimeoutAt] /
// [WaitSpec.KeepTokens].
func NewWait[D any]() WaitSpec[D] { return WaitSpec[D]{} }

// OnSignal adds a typed signal branch to w. Multiple OnSignal calls create a multi-event wait:
// whichever token receives a signal first wakes the run and executes fn.
func OnSignal[D, T any](w WaitSpec[D], tok TokenRef[T], fn func(s *SignalContext[D], payload T) (Transition[D], error), meta ...WaitMeta) WaitSpec[D] {
	var m WaitMeta
	if len(meta) > 0 {
		m = meta[0]
	}
	w.branches = append(w.branches, waitBranch[D]{
		token: tok.Raw(),
		meta:  m,
		handler: func(s *SignalContext[D], raw jsontext.Value) (Transition[D], error) {
			var v T
			if len(raw) > 0 && string(raw) != "null" {
				if err := json.Unmarshal(raw, &v); err != nil {
					return Transition[D]{}, fmt.Errorf("decode signal %q: %w", tok.Raw(), err)
				}
			}
			return fn(s, v)
		},
	})
	return w
}

// WithTimeout transitions to targetState if no signal arrives within duration d.
func (w WaitSpec[D]) WithTimeout(d time.Duration, targetState StateName, updateData ...func(D) D) WaitSpec[D] {
	w.hasTimeout = true
	w.timeoutAfter = d
	w.timeoutTarget = targetState
	if len(updateData) > 0 {
		w.timeoutData = updateData[0]
	}
	return w
}

// WithTimeoutAt transitions to targetState if no signal arrives before instant at.
func (w WaitSpec[D]) WithTimeoutAt(at time.Time, targetState StateName, updateData ...func(D) D) WaitSpec[D] {
	w.hasTimeout = true
	w.timeoutAt = at
	w.timeoutTarget = targetState
	if len(updateData) > 0 {
		w.timeoutData = updateData[0]
	}
	return w
}

// KeepTokens makes the run keep this wait's tokens after the wait ends, until the run ends.
//
// By default a token belongs to its wait: when the wait ends (a signal taken, or its timeout) every
// token of the wait is released and every other signal already stored for those tokens is
// discarded, so a stale or repeated decision can never answer a later wait (a duplicate "approve"
// from round one must not approve round two after "request changes"). A later [Resume] for a
// released token finds no owner: a no-op, or NOT_FOUND under [RequireActive].
//
// With KeepTokens the tokens stay with the run when the wait ends, and so do the signals stored
// for them: a signal sent between visits is stored (accepted under [RequireActive]) and taken the
// next time the run waits on that token. Use it for a loop where the same question comes back,
// such as an approval that escalates and returns to the same wait, and where an answer given in
// between must still count. The option applies to every token of the wait (every [OnSignal]
// branch). The run's end releases kept tokens as it releases every other token.
func (w WaitSpec[D]) KeepTokens() WaitSpec[D] {
	w.keepTokens = true
	return w
}

// ---- State options & Spec builder --------------------------------------------------------------

type stateConfig struct {
	label         string
	stage         string
	transitions   []StateName
	timeoutTarget StateName
	errorTarget   StateName
	terminal      bool
	maxAttempts   int
	backoff       []time.Duration
	stepTimeout   time.Duration
}

// StateOption configures a state on [Spec].
type StateOption func(*stateConfig)

// Label sets the human-readable state label shown in Mermaid diagrams and the admin UI.
func Label(text string) StateOption { return func(c *stateConfig) { c.label = text } }

// StageOf maps this technical state to a declared business [Stage] key for kit.WorkflowProgress.
func StageOf(stageKey string) StateOption { return func(c *stateConfig) { c.stage = stageKey } }

// TransitionsTo declares the normal outgoing target states from this state. Start-up validates
// every target exists, runtime refuses undeclared targets, and Mermaid draws these edges.
func TransitionsTo(targets ...StateName) StateOption {
	return func(c *stateConfig) { c.transitions = append(c.transitions, targets...) }
}

// TimeoutTo declares the outgoing timeout target state of a WaitState (annotated `: timeout` in Mermaid).
func TimeoutTo(target StateName) StateOption {
	return func(c *stateConfig) { c.timeoutTarget = target }
}

// OnPermanentFailure declares a compensation state entered when an ExternalState exhausts its
// retries or returns [Fatal] (annotated `: on error` in Mermaid).
func OnPermanentFailure(target StateName) StateOption {
	return func(c *stateConfig) { c.errorTarget = target }
}

// Terminal marks that this state may return [Complete] (or [Fail]). Drawn as `state --> [*]` in Mermaid.
func Terminal() StateOption { return func(c *stateConfig) { c.terminal = true } }

// Retries configures retry attempts (1..20) and backoff schedule for a state (last duration repeats).
func Retries(attempts int, backoff ...time.Duration) StateOption {
	return func(c *stateConfig) {
		c.maxAttempts = attempts
		if len(backoff) > 0 {
			c.backoff = slices.Clone(backoff)
		}
	}
}

// StepTimeout sets the per-attempt timeout of an ExternalState (default 30s, max 5m).
func StepTimeout(d time.Duration) StateOption {
	return func(c *stateConfig) { c.stepTimeout = d }
}

func defaultStateConfig() stateConfig {
	return stateConfig{
		maxAttempts: DefaultStepRetries,
		backoff:     []time.Duration{10 * time.Second, time.Minute, 5 * time.Minute},
		stepTimeout: DefaultStepTimeout,
	}
}

// stateDef is the type-erased runtime representation of one declared state.
type stateDef struct {
	name          StateName
	label         string
	stage         string
	kind          StateKind
	transitions   []StateName
	timeoutTarget StateName
	errorTarget   StateName
	terminal      bool
	maxAttempts   int
	backoff       []time.Duration
	stepTimeout   time.Duration

	runTx   func(ctx context.Context, cx fw.Context, tx *database.Tx, meta RunMeta, rawData jsontext.Value) (erasedTransition, error)
	runExt  func(ctx context.Context, cx fw.Context, meta RunMeta, attempt, maxAttempts int, rawData jsontext.Value) (erasedTransition, error)
	runWait func(meta RunMeta, rawData jsontext.Value) (erasedWaitSpec, error)
}

func (sd *stateDef) allowsTarget(target StateName, isTimeout, isError bool) bool {
	if isTimeout && sd.timeoutTarget == target {
		return true
	}
	if isError && sd.errorTarget == target {
		return true
	}
	return slices.Contains(sd.transitions, target)
}

func (sd *stateDef) backoffFor(attempt int) time.Duration {
	if len(sd.backoff) == 0 {
		return 10 * time.Second
	}
	idx := max(attempt-1, 0)
	if idx >= len(sd.backoff) {
		return sd.backoff[len(sd.backoff)-1]
	}
	return sd.backoff[idx]
}

type erasedTransition struct {
	kind       transitionKind
	next       StateName
	sleepFor   time.Duration
	sleepUntil time.Time
	dataJSON   jsontext.Value
	outputJSON jsontext.Value
	errorCode  string
	errorMsg   string
	attrs      map[string]string
	events     []event.Event
}

type erasedWaitBranch struct {
	token   string
	meta    WaitMeta
	handler func(ctx context.Context, cx fw.Context, tx *database.Tx, meta RunMeta, token, resumedBy string, rawData, rawPayload jsontext.Value) (erasedTransition, error)
}

type erasedWaitSpec struct {
	branches      []erasedWaitBranch
	hasTimeout    bool
	timeoutAfter  time.Duration
	timeoutAt     time.Time
	timeoutTarget StateName
	timeoutData   func(rawData jsontext.Value) (jsontext.Value, error)
	keepTokens    bool
}

// workflowDef is the type-erased compiled workflow definition registered in [Workflows].
type workflowDef struct {
	spec       *kindSpec
	stateOrder []StateName
	states     map[StateName]*stateDef
	initData   func(rawInput jsontext.Value) (jsontext.Value, error)
	problems   []string
}

// Spec builds an explicit state machine for a workflow [Kind].
type Spec[I, D, O any] struct {
	def *workflowDef
}

// Define starts defining the state machine for kind k. initData maps the workflow's typed input I
// into its initial durable state data D when a run starts.
func Define[I, D, O any](k Kind[I, D, O], initData func(I) D) *Spec[I, D, O] {
	d := &workflowDef{
		spec:   k.spec,
		states: map[StateName]*stateDef{},
		initData: func(rawInput jsontext.Value) (jsontext.Value, error) {
			var in I
			if len(rawInput) > 0 && string(rawInput) != "null" {
				if err := json.Unmarshal(rawInput, &in); err != nil {
					return nil, err
				}
			}
			initial := initData(in)
			b, err := json.Marshal(initial)
			if err != nil {
				return nil, err
			}
			return jsontext.Value(b), nil
		},
	}
	if k.spec == nil {
		d.problems = append(d.problems, "workflow: Define requires a kind created by workflow.NewKind")
	}
	if initData == nil {
		d.problems = append(d.problems, "workflow: Define requires a non-nil initData function")
	}
	return &Spec[I, D, O]{def: d}
}

func (s *Spec[I, D, O]) addState(sd *stateDef) {
	if !namePattern.MatchString(string(sd.name)) {
		s.def.problems = append(s.def.problems, fmt.Sprintf("state name %q must match [a-z][a-z0-9-]{0,62}", sd.name))
	}
	if _, dup := s.def.states[sd.name]; dup {
		s.def.problems = append(s.def.problems, fmt.Sprintf("duplicate state %q", sd.name))
		return
	}
	s.def.stateOrder = append(s.def.stateOrder, sd.name)
	s.def.states[sd.name] = sd
}

func eraseTransition[D any](tr Transition[D]) (erasedTransition, error) {
	if tr.kind == 0 {
		return erasedTransition{}, errors.New("workflow: state handler returned a zero Transition")
	}
	dataBytes, err := json.Marshal(tr.data)
	if err != nil {
		return erasedTransition{}, fmt.Errorf("workflow: marshal state data: %w", err)
	}
	var outBytes jsontext.Value
	if tr.hasOutput {
		b, err := json.Marshal(tr.output)
		if err != nil {
			return erasedTransition{}, fmt.Errorf("workflow: marshal output: %w", err)
		}
		outBytes = jsontext.Value(b)
	}
	return erasedTransition{
		kind:       tr.kind,
		next:       tr.next,
		sleepFor:   tr.sleepFor,
		sleepUntil: tr.sleepUntil,
		dataJSON:   jsontext.Value(dataBytes),
		outputJSON: outBytes,
		errorCode:  tr.errorCode,
		errorMsg:   tr.errorMsg,
		attrs:      tr.attrs,
		events:     tr.events,
	}, nil
}

// TxState registers a transactional state executed inside a PostgreSQL transaction.
func (s *Spec[I, D, O]) TxState(name StateName, fn func(*TxContext[D]) (Transition[D], error), opts ...StateOption) *Spec[I, D, O] {
	cfg := defaultStateConfig()
	for _, o := range opts {
		o(&cfg)
	}
	if fn == nil {
		s.def.problems = append(s.def.problems, fmt.Sprintf("state %q: nil handler", name))
	}
	sd := &stateDef{
		name: name, label: cfg.label, stage: cfg.stage, kind: StateKindTx,
		transitions: cfg.transitions, timeoutTarget: cfg.timeoutTarget, errorTarget: cfg.errorTarget,
		terminal: cfg.terminal, maxAttempts: cfg.maxAttempts, backoff: cfg.backoff, stepTimeout: cfg.stepTimeout,
		runTx: func(ctx context.Context, cx fw.Context, tx *database.Tx, meta RunMeta, rawData jsontext.Value) (erasedTransition, error) {
			var data D
			if len(rawData) > 0 && string(rawData) != "null" {
				if err := json.Unmarshal(rawData, &data); err != nil {
					return erasedTransition{}, fmt.Errorf("decode data: %w", err)
				}
			}
			tc := &TxContext[D]{RunMeta: meta, ctx: ctx, cx: cx, tx: tx, Data: data}
			tr, err := fn(tc)
			if err != nil {
				return erasedTransition{}, err
			}
			return eraseTransition(tr)
		},
	}
	s.addState(sd)
	return s
}

// ExternalState registers a network/side-effect state executed outside any DB transaction.
func (s *Spec[I, D, O]) ExternalState(name StateName, fn func(*ExternalContext[D]) (Transition[D], error), opts ...StateOption) *Spec[I, D, O] {
	cfg := defaultStateConfig()
	for _, o := range opts {
		o(&cfg)
	}
	if fn == nil {
		s.def.problems = append(s.def.problems, fmt.Sprintf("state %q: nil handler", name))
	}
	sd := &stateDef{
		name: name, label: cfg.label, stage: cfg.stage, kind: StateKindExternal,
		transitions: cfg.transitions, timeoutTarget: cfg.timeoutTarget, errorTarget: cfg.errorTarget,
		terminal: cfg.terminal, maxAttempts: cfg.maxAttempts, backoff: cfg.backoff, stepTimeout: cfg.stepTimeout,
		runExt: func(ctx context.Context, cx fw.Context, meta RunMeta, attempt, maxAttempts int, rawData jsontext.Value) (erasedTransition, error) {
			var data D
			if len(rawData) > 0 && string(rawData) != "null" {
				if err := json.Unmarshal(rawData, &data); err != nil {
					return erasedTransition{}, fmt.Errorf("decode data: %w", err)
				}
			}
			ec := &ExternalContext[D]{RunMeta: meta, ctx: ctx, cx: cx, attempt: attempt, maxAttempts: maxAttempts, Data: data}
			tr, err := fn(ec)
			if err != nil {
				return erasedTransition{}, err
			}
			return eraseTransition(tr)
		},
	}
	s.addState(sd)
	return s
}

// WaitState registers a state that suspends the run waiting for one or more signals and an optional
// timeout.
func (s *Spec[I, D, O]) WaitState(name StateName, fn func(RunMeta, D) WaitSpec[D], opts ...StateOption) *Spec[I, D, O] {
	cfg := defaultStateConfig()
	for _, o := range opts {
		o(&cfg)
	}
	if fn == nil {
		s.def.problems = append(s.def.problems, fmt.Sprintf("state %q: nil wait builder", name))
	}
	sd := &stateDef{
		name: name, label: cfg.label, stage: cfg.stage, kind: StateKindWait,
		transitions: cfg.transitions, timeoutTarget: cfg.timeoutTarget, errorTarget: cfg.errorTarget,
		terminal: cfg.terminal, maxAttempts: cfg.maxAttempts, backoff: cfg.backoff, stepTimeout: cfg.stepTimeout,
		runWait: func(meta RunMeta, rawData jsontext.Value) (erasedWaitSpec, error) {
			var data D
			if len(rawData) > 0 && string(rawData) != "null" {
				if err := json.Unmarshal(rawData, &data); err != nil {
					return erasedWaitSpec{}, fmt.Errorf("decode data: %w", err)
				}
			}
			ws := fn(meta, data)
			out := erasedWaitSpec{
				hasTimeout:    ws.hasTimeout,
				timeoutAfter:  ws.timeoutAfter,
				timeoutAt:     ws.timeoutAt,
				timeoutTarget: ws.timeoutTarget,
				keepTokens:    ws.keepTokens,
			}
			if ws.timeoutData != nil {
				td := ws.timeoutData
				out.timeoutData = func(raw jsontext.Value) (jsontext.Value, error) {
					var cur D
					if len(raw) > 0 && string(raw) != "null" {
						if err := json.Unmarshal(raw, &cur); err != nil {
							return nil, err
						}
					}
					next := td(cur)
					b, err := json.Marshal(next)
					if err != nil {
						return nil, err
					}
					return jsontext.Value(b), nil
				}
			}
			for _, b := range ws.branches {
				br := b
				out.branches = append(out.branches, erasedWaitBranch{
					token: br.token,
					meta:  br.meta,
					handler: func(ctx context.Context, cx fw.Context, tx *database.Tx, meta RunMeta, token, resumedBy string, rawData, rawPayload jsontext.Value) (erasedTransition, error) {
						var cur D
						if len(rawData) > 0 && string(rawData) != "null" {
							if err := json.Unmarshal(rawData, &cur); err != nil {
								return erasedTransition{}, fmt.Errorf("decode data: %w", err)
							}
						}
						sc := &SignalContext[D]{RunMeta: meta, ctx: ctx, cx: cx, tx: tx, token: token, resumedBy: resumedBy, Data: cur}
						tr, err := br.handler(sc, rawPayload)
						if err != nil {
							return erasedTransition{}, err
						}
						return eraseTransition(tr)
					},
				})
			}
			return out, nil
		},
	}
	s.addState(sd)
	return s
}

// Validate checks the state graph and kind limits, returning every problem found.
func (s *Spec[I, D, O]) Validate() []string { return s.def.validate() }

// Mermaid returns the deterministic Mermaid stateDiagram-v2 for this workflow definition.
func (s *Spec[I, D, O]) Mermaid() string { return s.def.mermaid() }

func (d *workflowDef) validate() []string {
	probs := slices.Clone(d.problems)
	if d.spec == nil {
		return probs
	}
	sp := d.spec
	if !namePattern.MatchString(sp.name) {
		probs = append(probs, fmt.Sprintf("workflow name %q must match [a-z][a-z0-9-]{0,62}", sp.name))
	}
	if sp.version < 1 {
		probs = append(probs, fmt.Sprintf("workflow %q: version must be >= 1", sp.name))
	}
	if sp.maxActive < MinMaxActivePerClient || sp.maxActive > MaxMaxActivePerClient {
		probs = append(probs, fmt.Sprintf("workflow %q: maxActive must be %d..%d", sp.name, MinMaxActivePerClient, MaxMaxActivePerClient))
	}
	if sp.maxTransitions < MinMaxTransitions || sp.maxTransitions > MaxMaxTransitions {
		probs = append(probs, fmt.Sprintf("workflow %q: maxTransitions must be %d..%d", sp.name, MinMaxTransitions, MaxMaxTransitions))
	}
	if sp.defaultTimeout < 0 || sp.defaultTimeout > MaxDefaultTimeout {
		probs = append(probs, fmt.Sprintf("workflow %q: defaultTimeout must be 0..%s", sp.name, MaxDefaultTimeout))
	}
	if sp.initial == "" {
		probs = append(probs, fmt.Sprintf("workflow %q: InitialState is required", sp.name))
	} else if _, ok := d.states[sp.initial]; !ok {
		probs = append(probs, fmt.Sprintf("workflow %q: initial state %q is not defined", sp.name, sp.initial))
	}
	stageKeys := map[string]bool{}
	for _, st := range sp.stages {
		if !namePattern.MatchString(st.Key) {
			probs = append(probs, fmt.Sprintf("workflow %q: stage key %q must match [a-z][a-z0-9-]{0,62}", sp.name, st.Key))
		}
		if stageKeys[st.Key] {
			probs = append(probs, fmt.Sprintf("workflow %q: duplicate stage key %q", sp.name, st.Key))
		}
		stageKeys[st.Key] = true
	}

	for _, name := range d.stateOrder {
		sd := d.states[name]
		if sd == nil {
			continue
		}
		if sd.maxAttempts < 1 || sd.maxAttempts > MaxStepRetries {
			probs = append(probs, fmt.Sprintf("workflow %q state %q: retries must be 1..%d", sp.name, name, MaxStepRetries))
		}
		if sd.stepTimeout <= 0 || sd.stepTimeout > MaxStepTimeout {
			probs = append(probs, fmt.Sprintf("workflow %q state %q: stepTimeout must be >0 and <= %s", sp.name, name, MaxStepTimeout))
		}
		if sd.stage != "" && len(stageKeys) > 0 && !stageKeys[sd.stage] {
			probs = append(probs, fmt.Sprintf("workflow %q state %q: stage %q is not declared in Stages(...)", sp.name, name, sd.stage))
		}
		hasOutgoing := len(sd.transitions) > 0 || sd.timeoutTarget != "" || sd.errorTarget != ""
		if !hasOutgoing && !sd.terminal {
			probs = append(probs, fmt.Sprintf("workflow %q state %q: must declare TransitionsTo(...) or Terminal()", sp.name, name))
		}
		for _, target := range sd.transitions {
			if _, ok := d.states[target]; !ok {
				probs = append(probs, fmt.Sprintf("workflow %q state %q: transition target %q is not defined", sp.name, name, target))
			}
		}
		if sd.timeoutTarget != "" {
			if _, ok := d.states[sd.timeoutTarget]; !ok {
				probs = append(probs, fmt.Sprintf("workflow %q state %q: timeout target %q is not defined", sp.name, name, sd.timeoutTarget))
			}
		}
		if sd.errorTarget != "" {
			if _, ok := d.states[sd.errorTarget]; !ok {
				probs = append(probs, fmt.Sprintf("workflow %q state %q: error target %q is not defined", sp.name, name, sd.errorTarget))
			}
		}
	}

	// Reachability from InitialState.
	if _, ok := d.states[sp.initial]; ok {
		visited := map[StateName]bool{}
		queue := []StateName{sp.initial}
		visited[sp.initial] = true
		for len(queue) > 0 {
			cur := queue[0]
			queue = queue[1:]
			sd := d.states[cur]
			if sd == nil {
				continue
			}
			edges := slices.Clone(sd.transitions)
			if sd.timeoutTarget != "" {
				edges = append(edges, sd.timeoutTarget)
			}
			if sd.errorTarget != "" {
				edges = append(edges, sd.errorTarget)
			}
			for _, next := range edges {
				if _, exists := d.states[next]; exists && !visited[next] {
					visited[next] = true
					queue = append(queue, next)
				}
			}
		}
		for _, name := range d.stateOrder {
			if !visited[name] {
				probs = append(probs, fmt.Sprintf("workflow %q state %q: unreachable from initial state %q", sp.name, name, sp.initial))
			}
		}
	}
	return probs
}

// mermaidID is what a state is called inside a diagram; its label is what a reader sees. A name does not
// do: Mermaid reads a hyphen as the start of an arrow, and note, class or default as words of its own.
func mermaidID(name string) string { return "s_" + strings.ReplaceAll(name, "-", "_") }

// mermaid generates the deterministic Mermaid stateDiagram-v2 matching conformance/workflows/mermaid.json.
func (d *workflowDef) mermaid() string {
	var b strings.Builder
	b.WriteString("stateDiagram-v2\n")
	if d.spec != nil && d.spec.initial != "" {
		b.WriteString("    [*] --> ")
		b.WriteString(mermaidID(string(d.spec.initial)))
		b.WriteByte('\n')
	}
	for _, name := range d.stateOrder {
		sd := d.states[name]
		if sd == nil {
			continue
		}
		b.WriteString(`    state "`)
		b.WriteString(strings.ReplaceAll(cmp.Or(sd.label, string(name)), `"`, `'`))
		b.WriteString(`" as `)
		b.WriteString(mermaidID(string(name)))
		b.WriteByte('\n')
	}
	for _, name := range d.stateOrder {
		sd := d.states[name]
		if sd == nil {
			continue
		}
		if sd.terminal && len(sd.transitions) == 0 {
			b.WriteString("    ")
			b.WriteString(mermaidID(string(name)))
			b.WriteString(" --> [*]\n")
		} else {
			for _, t := range sd.transitions {
				b.WriteString("    ")
				b.WriteString(mermaidID(string(name)))
				b.WriteString(" --> ")
				b.WriteString(mermaidID(string(t)))
				b.WriteByte('\n')
			}
			if sd.terminal {
				b.WriteString("    ")
				b.WriteString(mermaidID(string(name)))
				b.WriteString(" --> [*]\n")
			}
		}
		if sd.timeoutTarget != "" {
			b.WriteString("    ")
			b.WriteString(mermaidID(string(name)))
			b.WriteString(" --> ")
			b.WriteString(mermaidID(string(sd.timeoutTarget)))
			b.WriteString(" : timeout\n")
		}
		if sd.errorTarget != "" {
			b.WriteString("    ")
			b.WriteString(mermaidID(string(name)))
			b.WriteString(" --> ")
			b.WriteString(mermaidID(string(sd.errorTarget)))
			b.WriteString(" : on error\n")
		}
	}
	return b.String()
}

// mermaidForRun annotates the workflow's Mermaid diagram with visited, current, and failed classes.
func (d *workflowDef) mermaidForRun(run RunView, transitions []TransitionView) string {
	var b strings.Builder
	b.WriteString(d.mermaid())
	visited := map[string]bool{}
	for _, tr := range transitions {
		visited[tr.StateName] = true
	}
	b.WriteString("    classDef visited fill:#dcfce7,stroke:#16a34a,color:#14532d\n")
	b.WriteString("    classDef current fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#1e3a8a\n")
	b.WriteString("    classDef failed fill:#fee2e2,stroke:#dc2626,stroke-width:2px,color:#7f1d1d\n")
	for _, name := range d.stateOrder {
		sn := string(name)
		switch {
		case sn == run.CurrentState && run.State == StateFailed:
			b.WriteString("    class " + mermaidID(sn) + " failed\n")
		case sn == run.CurrentState && !run.State.Terminal():
			b.WriteString("    class " + mermaidID(sn) + " current\n")
		case visited[sn] || (sn == run.CurrentState && run.State == StateCompleted):
			b.WriteString("    class " + mermaidID(sn) + " visited\n")
		}
	}
	return b.String()
}
