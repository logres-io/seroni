package clientlifecycle

import (
	"context"
	"errors"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/usecase"
)

// Event is the event of a transition of the module (contract section 10): its type is
// {application}:lifecycle:client:{what}. It carries the client's code, its platform id, the state,
// and the instants and ids of the row: no name, no reason, no counts of the client's rows.
type Event struct {
	Meta event.Metadata `json:"-"`
	// Client is the client's code; PlatformID the platform's id ("" for a client named in code).
	Client     string `json:"client"`
	PlatformID string `json:"platformId,omitzero"`
	// State is the state after the change, From the state before ("" for a new row).
	State State `json:"state"`
	From  State `json:"from,omitzero"`
	// The offboarding's id, date and the instant the purge starts, while one is open.
	OffboardingID string    `json:"offboardingId,omitzero"`
	OffboardDate  time.Time `json:"offboardDate,omitzero"`
	PurgeAt       time.Time `json:"purgeAt,omitzero"`
	// Transition and RunID name the transition and its long run; ExportRunID the export.
	Transition  string `json:"transition,omitzero"`
	RunID       string `json:"runId,omitzero"`
	ExportRunID string `json:"exportRunId,omitzero"`
	// ProofID is the proof of a purge; FailureCode the code of a failed transition.
	ProofID     string `json:"proofId,omitzero"`
	FailureCode string `json:"failureCode,omitzero"`
	// At is when the change was made.
	At time.Time `json:"at"`
}

// Metadata implements event.Event.
func (e Event) Metadata() event.Metadata { return e.Meta }

// EventType is the type of an event of the module: {application}:lifecycle:client:{what}.
func EventType(application, what string) string { return application + ":lifecycle:client:" + what }

// EventNames are the last segments of the module's event types.
func EventNames() []string {
	return []string{
		"onboarding-started", "onboarded", "suspended", "resumed", "offboarding-started", "offboarding-cancelled",
		"export-started", "exported", "purge-date-confirmed", "purge-forced", "purge-started", "purged",
		"transition-failed", "transition-started",
	}
}

// command is the input of every use case of the module; each reads what it needs.
type command struct {
	usecase.NoAuditData
	Client fw.ClientID
	// apply: the platform's answer
	Answer PlatformState
	Found  bool
	Adopt  bool
	Static bool
	// finish, record-failure: the run and its transition
	Run         string
	Transition  string
	FailureCode string
	// finish of a purge
	KeyDestroyedAt time.Time
	Hooks          []HookCount
	// operator actions
	Operator string
	// start-purge, record-export: the offboarding concerned
	Offboarding string
	// record-export
	ExportRun string
}

// lifecycleCase is a use case of the module: the row is loaded once, then execute decides.
type lifecycleCase struct {
	authorize func(cx fw.Context) (usecase.Grant, error)
	execute   func(ctx context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error)
}

func (u lifecycleCase) Validate(_ context.Context, cx fw.Context, cmd command) error {
	if cmd.Client != cx.Client() {
		return usecase.Validation(usecase.MustErrorCode("CLIENT_MISMATCH"), "A client's row is changed for its own client only.")
	}
	return nil
}

func (u lifecycleCase) Authorize(_ context.Context, cx fw.Context, _ command) (usecase.Grant, error) {
	return u.authorize(cx)
}

func (u lifecycleCase) Execute(ctx context.Context, cx fw.Context, a usecase.Authorized[command], db database.Conn) (*usecase.Plan[Event], error) {
	cmd := a.Command()
	row, found, err := repo{}.Find(ctx, db, cx.Client(), cmd.Client)
	if err != nil {
		return nil, err
	}
	return u.execute(ctx, cx, cmd, row, found)
}

// internal authorizes a use case that no route reaches: the module runs it from what the platform
// answered, from its own timers and runs, and from the reconcile.
func internal(fw.Context) (usecase.Grant, error) { return usecase.Public(), nil }

type useCases struct {
	apply, finish, startPurge, recordExport, recordFailure, restart, confirmDate, forcePurge, startExport *usecase.Defined[command, Event]
}

func (r *Registry) defineUseCases(runner *usecase.Runner) error {
	retry, err := usecase.Retry(3, 20*time.Millisecond)
	if err != nil {
		return err
	}
	policy := usecase.WithConflictPolicy(retry)
	define := func(dst **usecase.Defined[command, Event], name usecase.Name, u lifecycleCase) {
		if err != nil {
			return
		}
		*dst, err = usecase.Define(runner, name, u, policy)
	}
	operator := func(cx fw.Context) (usecase.Grant, error) {
		if !cx.IsPlatformOperator() {
			return usecase.Grant{}, usecase.Authorization(usecase.MustErrorCode("OPERATORS_ONLY"), "This is for platform operators only.")
		}
		perm, err := r.managePermission()
		if err != nil {
			return usecase.Grant{}, err
		}
		return usecase.Require(cx, perm)
	}
	define(&r.uc.apply, usecase.MustName("apply-client-state"), lifecycleCase{authorize: internal, execute: r.executeApply})
	define(&r.uc.finish, usecase.MustName("finish-client-transition"), lifecycleCase{authorize: internal, execute: r.executeFinish})
	define(&r.uc.startPurge, usecase.MustName("start-client-purge"), lifecycleCase{authorize: internal, execute: r.executeStartPurge})
	define(&r.uc.recordExport, usecase.MustName("record-client-export"), lifecycleCase{authorize: internal, execute: r.executeRecordExport})
	define(&r.uc.recordFailure, usecase.MustName("record-client-transition-failure"), lifecycleCase{authorize: internal, execute: r.executeRecordFailure})
	define(&r.uc.restart, usecase.MustName("restart-client-transition"), lifecycleCase{authorize: operator, execute: r.executeRestart})
	define(&r.uc.confirmDate, usecase.MustName("confirm-client-purge-date"), lifecycleCase{authorize: operator, execute: r.executeConfirmDate})
	define(&r.uc.forcePurge, usecase.MustName("force-client-purge"), lifecycleCase{authorize: operator, execute: r.executeForcePurge})
	define(&r.uc.startExport, usecase.MustName("start-client-export"), lifecycleCase{authorize: r.authorizeExport, execute: r.executeStartExport})
	return err
}

func (r *Registry) authorizeExport(cx fw.Context) (usecase.Grant, error) {
	if cx.IsPlatformOperator() {
		perm, err := r.managePermission()
		if err != nil {
			return usecase.Grant{}, err
		}
		return usecase.Require(cx, perm)
	}
	if r.exportPerm == (fw.Permission{}) {
		return usecase.Grant{}, usecase.Authorization(usecase.MustErrorCode("OPERATORS_ONLY"), "Only an operator starts an export.")
	}
	return usecase.Require(cx, r.exportPerm)
}

// event makes the event of a change of c.
func (r *Registry) event(cx fw.Context, what string, c Client, from State) (Event, error) {
	t, err := event.ParseType(EventType(r.applicationCode(), what))
	if err != nil {
		return Event{}, err
	}
	return Event{
		Meta:   r.events.Metadata(cx, t, c.Code.String()),
		Client: c.Code.String(), PlatformID: c.PlatformID, State: c.State, From: from,
		OffboardingID: c.OffboardingID, OffboardDate: c.OffboardDate, PurgeAt: c.PurgeAt,
		RunID: c.RunID, Transition: c.RunTransition, ExportRunID: c.LatestExportRunID, At: r.clock.Now(),
	}, nil
}

// planFor makes the plan that writes c (inserted when it was not found) with the event.
func planFor(row usecase.Loaded[Client], found bool, cx fw.Context, c Client, ev Event, steps ...usecase.Step) *usecase.Plan[Event] {
	var write usecase.Step
	if found {
		write = usecase.Update(row.With(c), repo{})
	} else {
		write = usecase.Insert(usecase.NewFresh(cx, c), repo{})
	}
	return usecase.NewPlan(ev, append([]usecase.Step{write}, steps...)...)
}

// takePlatform copies what the platform said into the row.
func takePlatform(c *Client, a PlatformState, found bool, now time.Time) {
	c.PlatformCheckedAt = now
	if !found {
		c.PlatformStatus, c.PlatformEntitled = PlatformGone, false
		return
	}
	c.PlatformID, c.PlatformStatus, c.PlatformEntitled, c.PlatformRevision = a.PlatformID, a.Status, a.Enabled, a.Revision
	if c.FailureCode == FailureGoneWithoutOffboarding {
		c.FailureCode, c.FailureAt = "", time.Time{}
	}
}

// hookPointOf is the hook point a transition's run calls first.
func hookPointOf(transition string) hookPoint {
	switch transition {
	case transitionOnboard:
		return pointOnboard
	case transitionSuspend:
		return pointSuspend
	case transitionResume:
		return pointResume
	case transitionPurge:
		return pointPurge
	}
	return 0
}

// startTransition puts the start of a transition's run in the plan, or, while another run is under
// way, marks it pending. A suspension or return without hooks starts nothing.
func (r *Registry) startTransition(cx fw.Context, c *Client, transition, offboardingID string, steps *[]usecase.Step) error {
	if transition != transitionPurge && !r.hasHooks(hookPointOf(transition)) {
		// A suspension or return that waited is overtaken all the same.
		if c.PendingTransition == transitionSuspend || c.PendingTransition == transitionResume {
			c.PendingTransition = ""
		}
		return nil
	}
	if c.RunID != "" {
		c.PendingTransition = transition
		return nil
	}
	started, err := longrun.Start(r.runs, cx, transitionKind, transitionParams{Transition: transition, OffboardingID: offboardingID})
	if err != nil {
		return err
	}
	c.RunID, c.RunTransition, c.PendingTransition = started.ID(), transition, ""
	*steps = append(*steps, started.Step())
	return nil
}

// startAgain starts the row's failed transition once more. One that waited for it still waits: the
// last step of the new run starts it.
func (r *Registry) startAgain(cx fw.Context, c *Client, offboardingID string, steps *[]usecase.Step) error {
	waiting := c.PendingTransition
	if err := r.startTransition(cx, c, c.RunTransition, offboardingID, steps); err != nil {
		return err
	}
	c.PendingTransition = waiting
	return nil
}

// startExportRun puts the start of an export run in the plan; with no export hooks there is
// nothing to export and the offboarding export is done at once.
func (r *Registry) startExportRun(cx fw.Context, c *Client, offboardingID string, now time.Time, steps *[]usecase.Step) error {
	if !r.hasHooks(pointExport) {
		if offboardingID != "" {
			c.ExportedAt, c.ExportRunID = now, ""
		}
		return nil
	}
	started, err := longrun.Start(r.runs, cx, exportKind, exportParams{OffboardingID: offboardingID})
	if err != nil {
		return err
	}
	c.LatestExportRunID = started.ID()
	*steps = append(*steps, started.Step())
	return nil
}

// purgeAtOf is when the purge of an offboarding starts (contract section 9.3), and whether the date
// is nearer than client-lifecycle.min-wait allows without an operator.
func (r *Registry) purgeAtOf(announced, date time.Time) (time.Time, bool) {
	lead := date.Add(-r.purgeLead)
	floor := announced.Add(r.minWait)
	if lead.Before(floor) {
		return floor, true
	}
	return lead, false
}

// waitsForConfirmation reports whether an operator has to confirm the date of an offboarding first.
// The date itself decides as well: the row has room for one failure, and that of another run may
// have taken the place of DATE_TOO_NEAR, or cleared it.
func (r *Registry) waitsForConfirmation(c Client) bool {
	if c.DateConfirmedBy != "" {
		return false
	}
	_, near := r.purgeAtOf(c.OffboardingAnnouncedAt, c.OffboardDate)
	return near || c.FailureCode == FailureDateTooNear
}

func (r *Registry) executeApply(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	now := r.clock.Now()
	var facts *rowFacts
	if found {
		f := factsOf(row.Get())
		facts = &f
	}
	d := decide(facts, cmd.Answer, cmd.Found, cmd.Adopt)
	switch {
	case d.refused:
		return usecase.NoChangeBecause[Event](FailureIdentifierReused), nil
	case d.stale:
		return usecase.NoChangeBecause[Event]("not newer"), nil
	case !d.change:
		return usecase.NoChangeBecause[Event]("platform columns"), nil
	}
	c := Client{Code: cmd.Client, FirstSeenAt: now, CreatedAt: now}
	var from State
	if found {
		from = row.Get().State
		if !d.fresh {
			c = row.Get()
		} else {
			c.CreatedAt = row.Get().CreatedAt
		}
	}
	takePlatform(&c, cmd.Answer, cmd.Found, now)
	c.State, c.UpdatedAt = d.to, now
	if d.failure != "" {
		c.FailureCode, c.FailureAt = d.failure, now
	}
	var steps []usecase.Step
	var jobs []usecase.DispatchJob
	switch d.to {
	case Suspended:
		c.SuspendedAt = now
	case Active:
		if from == Suspended {
			c.ResumedAt = now
		}
	case Offboarding:
		old := c
		o := cmd.Answer.Offboarding
		c.OffboardingID, c.OffboardingAnnouncedAt, c.OffboardDate = o.ID, o.AnnouncedAt, o.Date
		c.ExportedAt, c.ExportRunID, c.DateConfirmedBy, c.PurgeForcedBy = time.Time{}, "", "", ""
		near := false
		c.PurgeAt, near = r.purgeAtOf(o.AnnouncedAt, o.Date)
		if near {
			c.FailureCode, c.FailureAt = FailureDateTooNear, now
		} else if c.FailureCode == FailureDateTooNear || c.FailureCode == FailureExportNotDone || c.FailureCode == FailureClaimRefused {
			c.FailureCode, c.FailureAt = "", time.Time{}
		}
		if err := r.startExportRun(cx, &c, o.ID, now, &steps); err != nil {
			return nil, err
		}
		timer, err := r.purgeTimer(c, "")
		if err != nil {
			return nil, err
		}
		jobs = append(jobs, timer)
		if d.cleanup && old.LatestExportRunID != "" {
			if job, ok, err := r.cleanupJob(c); err != nil {
				return nil, err
			} else if ok {
				jobs = append(jobs, job)
			}
		}
	case Onboarding, Purging, Purged:
	}
	if d.event == "offboarding-cancelled" {
		c.OffboardingID, c.OffboardingAnnouncedAt, c.OffboardDate, c.PurgeAt = "", time.Time{}, time.Time{}, time.Time{}
		c.ExportedAt, c.ExportRunID, c.DateConfirmedBy, c.PurgeForcedBy = time.Time{}, "", "", ""
		if c.FailureCode == FailureDateTooNear || c.FailureCode == FailureExportNotDone || c.FailureCode == FailureClaimRefused {
			c.FailureCode, c.FailureAt = "", time.Time{}
		}
		if job, ok, err := r.cleanupJob(c); err != nil {
			return nil, err
		} else if ok {
			jobs = append(jobs, job)
		}
	}
	extra := ""
	if d.start != "" {
		if cmd.Static {
			// a client named in code is onboarded in process, not by a long run
		} else if err := r.startTransition(cx, &c, d.start, "", &steps); err != nil {
			return nil, err
		}
		if d.start == transitionOnboard && c.RunID == "" && c.PendingTransition == "" && !cmd.Static {
			// no onboarding hooks: onboarded at once
			if c.State == Onboarding {
				if c.serve() {
					c.State = Active
				} else {
					c.State = Suspended
				}
			}
			c.OnboardedAt = now
			extra = "onboarded"
		}
	}
	ev, err := r.event(cx, d.event, c, from)
	if err != nil {
		return nil, err
	}
	plan := planFor(row, found, cx, c, ev, steps...)
	if extra != "" {
		second, err := r.event(cx, extra, c, from)
		if err != nil {
			return nil, err
		}
		plan.Emit(second)
	}
	for _, j := range jobs {
		plan.Dispatch(j)
	}
	return plan, nil
}

// executeFinish ends a transition: the last step of its run calls it, joined to the step's
// transaction, so "the hooks finished" and "the state changed" commit together.
func (r *Registry) executeFinish(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return usecase.NoChangeBecause[Event]("no row"), nil
	}
	now := r.clock.Now()
	c := row.Get()
	if !cmd.Static && c.RunID != cmd.Run {
		return usecase.NoChangeBecause[Event]("another run"), nil
	}
	from := c.State
	c.RunID, c.UpdatedAt = "", now
	if c.Failures > 0 {
		c.FailureCode, c.FailureAt, c.Failures = "", time.Time{}, 0
	}
	var steps []usecase.Step
	var jobs []usecase.DispatchJob
	what := ""
	switch {
	case cmd.Transition == transitionOnboard && c.State == Onboarding:
		c.State, c.OnboardedAt = Suspended, now
		if c.serve() {
			c.State = Active
		}
		what = "onboarded"
	case cmd.Transition == transitionOnboard && c.OnboardedAt.IsZero():
		c.OnboardedAt = now // adopted, or moved on while the hooks ran
	case cmd.Transition == transitionPurge && c.State == Purging:
		c.State, c.PurgedAt, c.KeyDestroyedAt = Purged, now, cmd.KeyDestroyedAt
		proof := r.proofOf(c, cmd, now)
		steps = append(steps, usecase.Append(proof, proofs{}))
		job, err := r.reportJob(c, proof.ID)
		if err != nil {
			return nil, err
		}
		jobs = append(jobs, job)
		what = "purged"
		ev, err := r.event(cx, what, c, from)
		if err != nil {
			return nil, err
		}
		ev.ProofID = proof.ID
		plan := planFor(row, true, cx, c, ev, steps...)
		for _, j := range jobs {
			plan.Dispatch(j)
		}
		return plan, nil
	}
	if pending := c.PendingTransition; pending != "" {
		c.PendingTransition = ""
		if err := r.startTransition(cx, &c, pending, "", &steps); err != nil {
			return nil, err
		}
		if what == "" && c.RunID != "" {
			what = "transition-started"
		}
	}
	if what == "" {
		return usecase.NoChangeBecause[Event]("bookkeeping"), nil
	}
	ev, err := r.event(cx, what, c, from)
	if err != nil {
		return nil, err
	}
	return planFor(row, true, cx, c, ev, steps...), nil
}

// errBusy says a transition's run is under way and the purge must wait for it.
var errBusy = errors.New("clientlifecycle: a transition of the client is under way")

func (r *Registry) executeStartPurge(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return usecase.NoChangeBecause[Event]("no row"), nil
	}
	c := row.Get()
	now := r.clock.Now()
	if c.State != Offboarding || c.OffboardingID != cmd.Offboarding {
		return usecase.NoChangeBecause[Event]("not offboarding under this announcement"), nil
	}
	if c.RunID != "" {
		return nil, errBusy
	}
	from := c.State
	c.State, c.PurgeStartedAt, c.UpdatedAt = Purging, now, now
	c.FailureCode, c.FailureAt, c.Failures = "", time.Time{}, 0
	var steps []usecase.Step
	if err := r.startTransition(cx, &c, transitionPurge, c.OffboardingID, &steps); err != nil {
		return nil, err
	}
	ev, err := r.event(cx, "purge-started", c, from)
	if err != nil {
		return nil, err
	}
	return planFor(row, true, cx, c, ev, steps...), nil
}

func (r *Registry) executeRecordExport(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return usecase.NoChangeBecause[Event]("no row"), nil
	}
	c := row.Get()
	if c.State != Offboarding || c.OffboardingID == "" || c.OffboardingID != cmd.Offboarding || !c.ExportedAt.IsZero() {
		return usecase.NoChangeBecause[Event]("not the offboarding export"), nil
	}
	now := r.clock.Now()
	c.ExportedAt, c.ExportRunID, c.UpdatedAt = now, cmd.ExportRun, now
	if c.FailureCode == FailureExportNotDone {
		c.FailureCode, c.FailureAt = "", time.Time{}
	}
	ev, err := r.event(cx, "exported", c, c.State)
	if err != nil {
		return nil, err
	}
	ev.ExportRunID = cmd.ExportRun
	return planFor(row, true, cx, c, ev), nil
}

func (r *Registry) executeRecordFailure(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return usecase.NoChangeBecause[Event]("no row"), nil
	}
	c := row.Get()
	if c.RunID == "" || c.RunID != cmd.Run {
		return usecase.NoChangeBecause[Event]("another run"), nil
	}
	now := r.clock.Now()
	c.RunID, c.FailureCode, c.FailureAt, c.Failures, c.UpdatedAt = "", cmd.FailureCode, now, c.Failures+1, now
	var steps []usecase.Step
	if c.Failures < r.attempts {
		offboarding := ""
		if c.RunTransition == transitionPurge {
			offboarding = c.OffboardingID
		}
		if err := r.startAgain(cx, &c, offboarding, &steps); err != nil {
			return nil, err
		}
	}
	ev, err := r.event(cx, "transition-failed", c, c.State)
	if err != nil {
		return nil, err
	}
	ev.FailureCode, ev.Transition = cmd.FailureCode, c.RunTransition
	return planFor(row, true, cx, c, ev, steps...), nil
}

func (r *Registry) executeRestart(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return nil, usecase.NotFound(usecase.MustErrorCode("CLIENT_NOT_FOUND"), "There is no such client.")
	}
	c := row.Get()
	if c.RunID != "" || c.RunTransition == "" || c.FailureCode == "" {
		return nil, usecase.BusinessRule(usecase.MustErrorCode("NOTHING_TO_RESTART"), "No failed transition waits for an operator.")
	}
	now := r.clock.Now()
	c.Failures, c.UpdatedAt = 0, now
	var steps []usecase.Step
	offboarding := ""
	if c.RunTransition == transitionPurge {
		offboarding = c.OffboardingID
	}
	if err := r.startAgain(cx, &c, offboarding, &steps); err != nil {
		return nil, err
	}
	from, what := c.State, "transition-started"
	if c.RunID == "" {
		// The program no longer has the hooks that failed: a client that arrives has arrived, and
		// what waited starts.
		c.FailureCode, c.FailureAt = "", time.Time{}
		pending := c.PendingTransition
		c.PendingTransition = ""
		if c.State == Onboarding {
			c.State, c.OnboardedAt, what = Suspended, now, "onboarded"
			if c.serve() {
				c.State = Active
			}
		} else if pending != "" {
			if err := r.startTransition(cx, &c, pending, "", &steps); err != nil {
				return nil, err
			}
		}
	}
	ev, err := r.event(cx, what, c, from)
	if err != nil {
		return nil, err
	}
	return planFor(row, true, cx, c, ev, steps...), nil
}

func (r *Registry) executeConfirmDate(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return nil, usecase.NotFound(usecase.MustErrorCode("CLIENT_NOT_FOUND"), "There is no such client.")
	}
	c := row.Get()
	if c.State != Offboarding || !r.waitsForConfirmation(c) {
		return nil, usecase.BusinessRule(usecase.MustErrorCode("NOTHING_TO_CONFIRM"), "No offboarding date waits for a confirmation.")
	}
	now := r.clock.Now()
	c.DateConfirmedBy, c.FailureCode, c.FailureAt, c.UpdatedAt = cmd.Operator, "", time.Time{}, now
	c.PurgeAt = later(c.OffboardDate.Add(-r.purgeLead), now)
	timer, err := r.purgeTimer(c, ":confirmed")
	if err != nil {
		return nil, err
	}
	ev, err := r.event(cx, "purge-date-confirmed", c, c.State)
	if err != nil {
		return nil, err
	}
	return planFor(row, true, cx, c, ev).Dispatch(timer), nil
}

func (r *Registry) executeForcePurge(_ context.Context, cx fw.Context, cmd command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return nil, usecase.NotFound(usecase.MustErrorCode("CLIENT_NOT_FOUND"), "There is no such client.")
	}
	c := row.Get()
	if c.State != Offboarding || !c.ExportedAt.IsZero() {
		return nil, usecase.BusinessRule(usecase.MustErrorCode("NOTHING_TO_FORCE"), "The client is not offboarding without an export.")
	}
	now := r.clock.Now()
	c.PurgeForcedBy, c.UpdatedAt = cmd.Operator, now
	if c.FailureCode == FailureExportNotDone {
		c.FailureCode, c.FailureAt = "", time.Time{}
	}
	ev, err := r.event(cx, "purge-forced", c, c.State)
	if err != nil {
		return nil, err
	}
	return planFor(row, true, cx, c, ev), nil
}

func (r *Registry) executeStartExport(_ context.Context, cx fw.Context, _ command, row usecase.Loaded[Client], found bool) (*usecase.Plan[Event], error) {
	if !found {
		return nil, usecase.NotFound(usecase.MustErrorCode("CLIENT_NOT_FOUND"), "There is no such client.")
	}
	c := row.Get()
	switch c.State {
	case Active, Suspended, Offboarding:
	case Onboarding, Purging, Purged:
		return nil, usecase.BusinessRule(usecase.MustErrorCode("CLIENT_NOT_EXPORTABLE"), "The client's data cannot be exported in its state.")
	}
	if !r.hasHooks(pointExport) {
		return nil, usecase.BusinessRule(usecase.MustErrorCode("NOTHING_TO_EXPORT"), "This application exports nothing.")
	}
	now := r.clock.Now()
	offboarding := ""
	if c.State == Offboarding && c.ExportedAt.IsZero() {
		offboarding = c.OffboardingID
	}
	var steps []usecase.Step
	if err := r.startExportRun(cx, &c, offboarding, now, &steps); err != nil {
		return nil, err
	}
	c.UpdatedAt = now
	ev, err := r.event(cx, "export-started", c, c.State)
	if err != nil {
		return nil, err
	}
	ev.ExportRunID = c.LatestExportRunID
	return planFor(row, true, cx, c, ev, steps...), nil
}
