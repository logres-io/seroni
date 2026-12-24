package workflow

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
)

// AuditEntityType is the entity type of the audit rows the module writes itself, for what an
// administrator does to a run (retry, cancel, reveal). A use case's Start, Resume and Cancel steps
// are module statements and never the subject of that use case's audit row.
const AuditEntityType = "WorkflowRun"

// ---- Start plan step ---------------------------------------------------------------------------

// StartOption configures [Start].
type StartOption func(*startCfg)

type startCfg struct {
	uniqueKey   string
	uniqueSkip  bool
	claims      []string
	attrs       map[string]string
	pinnedFlags map[string]any
	timeout     time.Duration
	hasTimeout  bool
	err         error
}

// Unique enforces that at most one active run of this workflow kind exists for (client, key).
// By default a duplicate start fails the use case with BUSINESS_RULE / WORKFLOW_ALREADY_ACTIVE;
// its detail existingRunId names the active run. Pass [UniqueSkipIfActive] to start nothing instead.
func Unique(key string) StartOption {
	return func(c *startCfg) {
		key = strings.TrimSpace(key)
		if key == "" || len(key) > 255 {
			c.err = errors.New("workflow: Unique key must be 1 to 255 characters")
			return
		}
		c.uniqueKey = key
	}
}

// UniqueSkipIfActive makes a duplicate [Unique] start do nothing instead of failing the use case:
// the use case commits, no run is started, and the active run is left as it is. The input, claims and
// attributes of the duplicate are dropped.
//
// [Started.ID] is then the id of a run that does not exist and never will: it is made before the
// key is looked at, and neither [Start] nor the use case says that the start was skipped. Do not
// store the id or put it in an event as if it named the run; [Workflows.View] does not find it. Where
// the caller needs the run, leave this option out: the refusal names the active run.
func UniqueSkipIfActive() StartOption {
	return func(c *startCfg) { c.uniqueSkip = true }
}

// Claim pre-claims one or more wait tokens atomically when the run starts so early resumes arriving
// before the workflow reaches its WaitState are stored in fw_workflow_resumes and taken when the run
// enters that wait. The run holds a claimed token from the start until that wait ends; then the
// token is released as any wait's token is (see [WaitSpec.KeepTokens]). An unclaimed token has no
// owner until the run first waits on it.
//
// Claim takes the token strings; [ClaimTokens] takes the typed references, so a token is spelled
// once, where it is declared.
func Claim(tokens ...string) StartOption {
	return func(c *startCfg) {
		for _, t := range tokens {
			t = strings.TrimSpace(t)
			if t == "" || len(t) > 255 {
				c.err = errors.New("workflow: claimed token must be 1 to 255 characters")
				return
			}
			c.claims = append(c.claims, t)
		}
	}
}

// ClaimTokens is [Claim] for typed token references: workflow.ClaimTokens(verdict.For(orderID)).
func ClaimTokens(refs ...AnyTokenRef) StartOption {
	tokens := make([]string, 0, len(refs))
	for _, r := range refs {
		if r == nil {
			return func(c *startCfg) { c.err = errors.New("workflow: a nil token reference was claimed") }
		}
		tokens = append(tokens, r.Raw())
	}
	return Claim(tokens...)
}

// Attr sets an initial searchable metadata attribute on the run (e.g., "order_id", "phase").
// Keep values short and non-sensitive.
func Attr(name, value string) StartOption {
	return func(c *startCfg) {
		if !attrNamePat.MatchString(name) {
			c.err = fmt.Errorf("workflow: attribute name %q must match [a-z][a-z0-9_.-]{0,62}", name)
			return
		}
		if len(value) > 255 {
			c.err = fmt.Errorf("workflow: attribute %q value exceeds 255 bytes", name)
			return
		}
		if c.attrs == nil {
			c.attrs = map[string]string{}
		}
		c.attrs[name] = value
	}
}

// PinBoolFlag resolves a boolean feature flag from f against cx at workflow start and freezes its
// value on the run so mid-flight flag toggles never change an in-flight workflow's behavior.
func PinBoolFlag(f *flags.Flags, cx fw.Context, flag flags.BoolFlag) StartOption {
	return func(c *startCfg) {
		if f == nil {
			c.err = errors.New("workflow: PinBoolFlag requires a non-nil *flags.Flags")
			return
		}
		if c.pinnedFlags == nil {
			c.pinnedFlags = map[string]any{}
		}
		c.pinnedFlags[flag.Key()] = f.Enabled(cx, flag)
	}
}

// PinEnumFlag resolves an enum feature flag from f against cx at workflow start and freezes it.
func PinEnumFlag[T ~string](f *flags.Flags, cx fw.Context, flag flags.EnumFlag[T]) StartOption {
	return func(c *startCfg) {
		if f == nil {
			c.err = errors.New("workflow: PinEnumFlag requires a non-nil *flags.Flags")
			return
		}
		if c.pinnedFlags == nil {
			c.pinnedFlags = map[string]any{}
		}
		c.pinnedFlags[flag.Key()] = string(flags.Variant(f, cx, flag))
	}
}

// RunTimeout overrides the workflow kind's DefaultTimeout for this run (0 disables overall deadline).
func RunTimeout(d time.Duration) StartOption {
	return func(c *startCfg) {
		if d < 0 || d > MaxDefaultTimeout {
			c.err = fmt.Errorf("workflow: RunTimeout must be 0..%s", MaxDefaultTimeout)
			return
		}
		c.timeout = d
		c.hasTimeout = true
	}
}

// Started is a workflow run prepared inside a use case's Execute. Nothing is persisted until the
// returned [Started.Step] commits in a usecase.Plan.
type Started struct {
	id   string
	step usecase.Step
}

// ID returns the run id (wfr_<TSID>) that will be written when the plan commits, unless the start is
// a duplicate skipped by [UniqueSkipIfActive]: then no run ever has this id.
func (s Started) ID() string { return s.id }

// Step returns the plan step to include in usecase.NewPlan.
func (s Started) Step() usecase.Step { return s.step }

// Start prepares a new run of workflow kind k with input, scoped to cx.Client(). Call it inside a
// use case's Execute and include started.Step() in the returned plan.
func Start[I, D, O any](w *Workflows, cx fw.Context, k Kind[I, D, O], input I, opts ...StartOption) (Started, error) {
	if cx.IsZero() {
		return Started{}, fw.ErrZeroContext
	}
	if w == nil || k.spec == nil {
		return Started{}, errors.New("workflow: Start requires a built *Workflows and a kind from workflow.NewKind")
	}
	def := w.def(k.spec.name)
	if def == nil {
		return Started{}, fmt.Errorf("workflow: kind %q is not registered (call workflow.Register)", k.spec.name)
	}
	if _, _, ok := w.endpoint(); !ok {
		return Started{}, errors.New("workflow: nothing delivers workflow dispatch jobs (call logres.ServeWorkflows, or workflow.WithLocalDelivery in local/test)")
	}
	var cfg startCfg
	for _, o := range opts {
		o(&cfg)
	}
	if cfg.err != nil {
		return Started{}, cfg.err
	}
	inputBytes, err := json.Marshal(input)
	if err != nil {
		return Started{}, fmt.Errorf("workflow: marshal input for %q: %w", k.spec.name, err)
	}
	if len(inputBytes) > w.maxPayload {
		return Started{}, usecase.Validation(usecase.MustErrorCode(CodePayloadTooLarge),
			"The workflow input exceeds the maximum allowed size.")
	}
	dataJSON, err := def.initData(jsontext.Value(inputBytes))
	if err != nil {
		return Started{}, fmt.Errorf("workflow: initialize state data for %q: %w", k.spec.name, err)
	}
	if len(dataJSON) > w.maxPayload {
		return Started{}, usecase.Validation(usecase.MustErrorCode(CodePayloadTooLarge),
			"The initial workflow state exceeds the maximum allowed size.")
	}
	var flagsJSON jsontext.Value
	if len(cfg.pinnedFlags) > 0 {
		fb, err := json.Marshal(cfg.pinnedFlags)
		if err != nil {
			return Started{}, fmt.Errorf("workflow: marshal pinned flags: %w", err)
		}
		flagsJSON = jsontext.Value(fb)
	}

	id := w.ids.Prefixed(idPrefix)
	p := pendingStart{
		w:           w,
		def:         def,
		id:          id,
		cx:          cx,
		input:       jsontext.Value(inputBytes),
		data:        dataJSON,
		pinnedFlags: flagsJSON,
		cfg:         cfg,
	}
	return Started{id: id, step: usecase.Statement(cx, func(ctx context.Context, tx *database.Tx) error {
		return insertStart(ctx, tx, cx.Client(), p)
	})}, nil
}

type pendingStart struct {
	w           *Workflows
	def         *workflowDef
	id          string
	cx          fw.Context
	input       jsontext.Value
	data        jsontext.Value
	pinnedFlags jsontext.Value
	cfg         startCfg
}

// insertStart is the start step: a module's statement, never the audit row's subject.
func insertStart(ctx context.Context, tx *database.Tx, client fw.ClientID, p pendingStart) error {
	w := p.w
	conn := tx.Conn()
	if _, err := conn.Exec(ctx, lockKindSQL, client.String(), p.def.spec.name); err != nil {
		return err
	}
	now := w.clock.Now()

	// Uniqueness check before active count so duplicate starts return the clear uniqueness outcome.
	if p.cfg.uniqueKey != "" {
		tag, err := conn.Exec(ctx, insertUniqueKeySQL, client.String(), p.def.spec.name, p.cfg.uniqueKey, p.id, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			if p.cfg.uniqueSkip {
				return nil
			}
			var existingID string
			_ = conn.QueryRow(ctx, selectUniqueKeySQL, client.String(), p.def.spec.name, p.cfg.uniqueKey).Scan(&existingID)
			return usecase.BusinessRule(usecase.MustErrorCode(CodeAlreadyActive),
				"An active workflow already exists for this key.").
				WithDetails(map[string]string{"workflow": p.def.spec.name, "uniqueKey": p.cfg.uniqueKey, "existingRunId": existingID})
		}
	}

	var active int
	if err := conn.QueryRow(ctx, countActiveSQL, client.String(), p.def.spec.name).Scan(&active); err != nil {
		return err
	}
	if active >= p.def.spec.maxActive {
		return usecase.BusinessRule(usecase.MustErrorCode(CodeLimit),
			"Too many workflows of this kind are already active.").
			WithDetails(map[string]string{"workflow": p.def.spec.name, "limit": strconv.Itoa(p.def.spec.maxActive)})
	}

	var deadline *time.Time
	timeout := p.def.spec.defaultTimeout
	if p.cfg.hasTimeout {
		timeout = p.cfg.timeout
	}
	if timeout > 0 {
		dl := now.Add(timeout)
		deadline = &dl
	}

	var principal *string
	if pr, ok := p.cx.Principal(); ok {
		s := pr.String()
		principal = &s
	}
	var startTP *string
	if sc, ok := trace.FromContext(ctx); ok && sc.IsValid() {
		tp := sc.Traceparent()
		startTP = &tp
	}
	initSD := p.def.states[p.def.spec.initial]
	var stage *string
	if initSD != nil && initSD.stage != "" {
		st := initSD.stage
		stage = &st
	}

	if _, err := conn.Exec(ctx, insertRunSQL,
		p.id, client.String(), p.def.spec.name, p.def.spec.version, string(p.def.spec.initial), stage, principal,
		p.cx.Correlation().String(), startTP,
		now, deadline, p.def.spec.purgeWhenFinished, nullableJSON(p.input), nullableJSON(p.data), nullableJSON(p.pinnedFlags),
	); err != nil {
		return err
	}

	for _, tok := range p.cfg.claims {
		tag, err := conn.Exec(ctx, insertClaimWaitSQL, client.String(), tok, p.id, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return usecase.BusinessRule(usecase.MustErrorCode(CodeTokenInUse),
				"Another active workflow already owns this wait token.").
				WithDetails(map[string]string{"token": tok})
		}
	}

	for k, v := range p.cfg.attrs {
		if _, err := conn.Exec(ctx, upsertAttrSQL, p.id, k, client.String(), v, now); err != nil {
			return err
		}
	}

	jobs := make([]usecase.DispatchJob, 0, 2)
	wakeJob, err := w.wakeJob(p.def.spec.name, p.id, 1, time.Time{})
	if err != nil {
		return err
	}
	jobs = append(jobs, wakeJob)
	if deadline != nil {
		dlJob, err := w.deadlineJob(p.def.spec.name, p.id, w.hopTime(now, *deadline))
		if err != nil {
			return err
		}
		jobs = append(jobs, dlJob)
	}
	return w.outbox.WriteDispatchJobs(ctx, tx, p.cx, jobs)
}

// ---- Resume plan step --------------------------------------------------------------------------

// ResumeOption configures [Resume].
type ResumeOption func(*resumeCfg)

type resumeCfg struct {
	requireActive bool
}

// RequireActive causes [Resume] to refuse the use case with NOT_FOUND / WORKFLOW_WAIT_NOT_FOUND
// when no active run currently owns the token (instead of succeeding as a no-op). A run owns a
// token while it waits on it, from the start for a token it [Claim]ed, and between visits for a
// token of a wait declared with [WaitSpec.KeepTokens]; a wait that ended released its other tokens.
func RequireActive() ResumeOption { return func(c *resumeCfg) { c.requireActive = true } }

// Resumed is a prepared signal delivery returned by [Resume]. Put [Resumed.Step] in a usecase.Plan
// so the signal commits atomically with the caller's domain update and audit row.
type Resumed struct {
	token string
	step  usecase.Step
}

// Token returns the concrete token string targeted by this resume.
func (r Resumed) Token() string { return r.token }

// Step returns the plan step to include in usecase.NewPlan.
func (r Resumed) Step() usecase.Step { return r.step }

// Resume prepares a typed signal delivery for token within cx.Client(). Call it inside a use case's
// Execute and include resumed.Step() in the returned plan.
func Resume[T any](w *Workflows, cx fw.Context, token TokenRef[T], payload T, opts ...ResumeOption) (Resumed, error) {
	if cx.IsZero() {
		return Resumed{}, fw.ErrZeroContext
	}
	if w == nil {
		return Resumed{}, errors.New("workflow: Resume requires a built *Workflows")
	}
	rawTok := strings.TrimSpace(token.Raw())
	if rawTok == "" || len(rawTok) > 255 {
		return Resumed{}, errors.New("workflow: Resume token must be 1 to 255 characters")
	}
	var cfg resumeCfg
	for _, o := range opts {
		o(&cfg)
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return Resumed{}, fmt.Errorf("workflow: marshal resume payload for %q: %w", rawTok, err)
	}
	if len(b) > w.maxPayload {
		return Resumed{}, usecase.Validation(usecase.MustErrorCode(CodePayloadTooLarge),
			"The signal payload exceeds the maximum allowed size.")
	}
	p := pendingResume{
		w:             w,
		cx:            cx,
		token:         rawTok,
		payload:       jsontext.Value(b),
		requireActive: cfg.requireActive,
	}
	return Resumed{token: rawTok, step: usecase.Statement(cx, func(ctx context.Context, tx *database.Tx) error {
		return deliverResume(ctx, tx, cx.Client(), p)
	})}, nil
}

type pendingResume struct {
	w             *Workflows
	cx            fw.Context
	token         string
	payload       jsontext.Value
	requireActive bool
}

// deliverResume is the resume step: a module's statement, never the audit row's subject.
func deliverResume(ctx context.Context, tx *database.Tx, client fw.ClientID, p pendingResume) error {
	delivered, err := p.w.deliverSignalInTx(ctx, tx, p.cx, client, "", p.token, p.payload)
	if err != nil {
		return err
	}
	if !delivered && p.requireActive {
		return usecase.NotFound(usecase.MustErrorCode(CodeWaitNotFound),
			"No active workflow is waiting for this signal.")
	}
	return nil
}

// deliverSignalInTx appends a resume row for (client, token) and, when the owning run is currently
// WAITING, bumps dispatch_seq and enqueues an immediate wake-up job in the same transaction.
//
// A run id in ofRun delivers only to a wait of that run: a token of another run is then no wait at
// all (false), as a caller that has checked one run must not reach a second. Empty means any run.
func (w *Workflows) deliverSignalInTx(ctx context.Context, tx *database.Tx, cx fw.Context, client fw.ClientID, ofRun, token string, payload jsontext.Value) (bool, error) {
	conn := tx.Conn()
	var runID string
	var waiting bool
	err := conn.QueryRow(ctx, selectWaitOwnerSQL, client.String(), token).Scan(&runID, &waiting)
	if err != nil {
		if errors.Is(err, errNoRows) {
			return false, nil
		}
		return false, err
	}
	if ofRun != "" && runID != ofRun {
		return false, nil // the token is another run's
	}

	var nextSeq int64
	if err := conn.QueryRow(ctx, selectNextResumeSeqSQL, runID, token).Scan(&nextSeq); err != nil {
		return false, err
	}
	var resumedBy *string
	if pr, ok := cx.Principal(); ok {
		s := pr.String()
		resumedBy = &s
	}
	var tp *string
	if sc, ok := trace.FromContext(ctx); ok && sc.IsValid() {
		s := sc.Traceparent()
		tp = &s
	}
	now := w.clock.Now()
	if _, err := conn.Exec(ctx, insertResumeSQL, runID, token, nextSeq, client.String(), nullableJSON(payload), resumedBy, tp, now); err != nil {
		return false, err
	}

	if waiting {
		var wfName string
		var newSeq int
		err := conn.QueryRow(ctx,
			`UPDATE fw_workflow_runs SET dispatch_seq = dispatch_seq + 1, updated_at = $3
			 WHERE id = $1 AND client_id = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
			 RETURNING workflow, dispatch_seq`,
			runID, client.String(), now,
		).Scan(&wfName, &newSeq)
		if err != nil {
			if errors.Is(err, errNoRows) {
				return true, nil
			}
			return false, err
		}
		if _, _, ok := w.endpoint(); ok {
			job, err := w.wakeJob(wfName, runID, newSeq, time.Time{})
			if err != nil {
				return false, err
			}
			if err := w.outbox.WriteDispatchJobs(ctx, tx, cx, []usecase.DispatchJob{job}); err != nil {
				return false, err
			}
		}
	}
	return true, nil
}

// ---- Cancel plan step --------------------------------------------------------------------------

// Cancel prepares an atomic cancel mark on runID inside cx.Client() and enqueues a wake-up job so
// sleeping/waiting runs transition to CANCELLED promptly.
func Cancel(w *Workflows, cx fw.Context, runID, reason string) (usecase.Step, error) {
	if cx.IsZero() {
		return nil, fw.ErrZeroContext
	}
	if w == nil || strings.TrimSpace(runID) == "" {
		return nil, errors.New("workflow: Cancel requires a built *Workflows and non-empty runID")
	}
	p := pendingCancel{w: w, cx: cx, runID: runID, reason: strings.TrimSpace(reason)}
	return usecase.Statement(cx, func(ctx context.Context, tx *database.Tx) error {
		_, err := p.w.markCancelInTx(ctx, tx, p.cx, cx.Client(), p.runID, p.reason)
		return err
	}), nil
}

type pendingCancel struct {
	w      *Workflows
	cx     fw.Context
	runID  string
	reason string
}

func (w *Workflows) markCancelInTx(ctx context.Context, tx *database.Tx, cx fw.Context, client fw.ClientID, runID, reason string) (bool, error) {
	conn := tx.Conn()
	now := w.clock.Now()
	var actor *string
	if pr, ok := cx.Principal(); ok {
		s := pr.String()
		actor = &s
	}
	var wfName string
	var newSeq int
	err := conn.QueryRow(ctx,
		`UPDATE fw_workflow_runs
		 SET cancel_requested_at = COALESCE(cancel_requested_at, $3),
		     cancel_requested_by = COALESCE(cancel_requested_by, $4),
		     cancel_reason = COALESCE(NULLIF($5, ''), cancel_reason),
		     dispatch_seq = dispatch_seq + 1,
		     updated_at = $3
		 WHERE id = $1 AND client_id = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
		 RETURNING workflow, dispatch_seq`,
		runID, client.String(), now, actor, reason,
	).Scan(&wfName, &newSeq)
	if err != nil {
		if errors.Is(err, errNoRows) {
			return false, nil
		}
		return false, err
	}
	if _, _, ok := w.endpoint(); ok {
		job, err := w.wakeJob(wfName, runID, newSeq, time.Time{})
		if err != nil {
			return false, err
		}
		if err := w.outbox.WriteDispatchJobs(ctx, tx, cx, []usecase.DispatchJob{job}); err != nil {
			return false, err
		}
	}
	return true, nil
}

// ---- Dispatch job builders (NO messageGroup; max-sleep-hop; DispatchPoolCode/ID) ----------------

// Delivery is the JSON payload of a workflow dispatch job.
type Delivery struct {
	Run      string `json:"run"`
	Seq      int    `json:"seq,omitzero"`
	Deadline bool   `json:"deadline,omitzero"`
}

func (w *Workflows) hopTime(now, target time.Time) time.Time {
	if target.IsZero() {
		return time.Time{}
	}
	maxAt := now.Add(w.maxSleepHop)
	if target.After(maxAt) {
		return maxAt
	}
	return target
}

// wakeJob builds a workflow wake-up dispatch job WITHOUT messageGroup so delayed sleep/timeout jobs
// never head-of-line block immediate resume or cancel jobs in flowcatalyst-go (group_hold.go).
func (w *Workflows) wakeJob(kind, runID string, seq int, at time.Time) (usecase.DispatchJob, error) {
	app, target, _ := w.endpoint()
	opts := []usecase.JobOption{
		usecase.JSONPayload(Delivery{Run: runID, Seq: seq}),
		usecase.IdempotencyKey(runID + ":w:" + strconv.Itoa(seq)),
		usecase.ExternalID(runID),
	}
	if !at.IsZero() {
		opts = append(opts, usecase.ScheduledFor(at))
	}
	if w.poolID != "" {
		opts = append(opts, usecase.DispatchPoolID(w.poolID))
	} else if w.poolCode != "" {
		opts = append(opts, usecase.DispatchPoolCode(w.poolCode))
	}
	return usecase.NewDispatchJob(app+":workflow:"+kind, target, opts...)
}

func (w *Workflows) deadlineJob(kind, runID string, at time.Time) (usecase.DispatchJob, error) {
	app, target, _ := w.endpoint()
	opts := []usecase.JobOption{
		usecase.JSONPayload(Delivery{Run: runID, Deadline: true}),
		usecase.IdempotencyKey(runID + ":dl:" + strconv.FormatInt(at.UTC().Unix(), 10)),
		usecase.ExternalID(runID),
		usecase.ScheduledFor(at),
	}
	if w.poolID != "" {
		opts = append(opts, usecase.DispatchPoolID(w.poolID))
	} else if w.poolCode != "" {
		opts = append(opts, usecase.DispatchPoolCode(w.poolCode))
	}
	return usecase.NewDispatchJob(app+":workflow:"+kind, target, opts...)
}
