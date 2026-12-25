package clientlifecycle

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"slices"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/usecase"
)

// The long-run kinds of the module (contract section 6). A transition kind allows two active runs
// per client so that the last step of one can start the next (a pending suspension); the registry
// row's run_id is what keeps one transition at a time.
var (
	transitionKind = longrun.NewKind[transitionParams, transitionCheckpoint, transitionResult]("client-lifecycle",
		longrun.MaxActive(2), longrun.TimeLimit(24*time.Hour))
	exportKind = longrun.NewKind[exportParams, exportCheckpoint, exportResult]("client-export",
		longrun.MaxActive(3), longrun.TimeLimit(24*time.Hour))
)

// KeyErasureWait is how long after a key is destroyed the platform's backups may still hold it
// (data protection, ruling 5): the proof's no_copy_after is at least this after key_destroyed_at.
const KeyErasureWait = 30 * 24 * time.Hour

// batch is how many rows or keys one step of the purge deletes.
const batch = 1000

type transitionParams struct {
	Transition    string `json:"transition"`
	OffboardingID string `json:"offboardingId,omitzero"`
}

type transitionCheckpoint struct {
	// Done are the keys of the units done: a new version with other hooks, whose list has other
	// indexes, can take over in the middle. Unit is how many they are, for a replica of a version
	// that kept an index only.
	Done []string `json:"done,omitzero"`
	Unit int      `json:"unit"`
	// At is the key of the unit that Inner, Counted and After belong to; Inner is its hook's checkpoint.
	At    string         `json:"at,omitzero"`
	Inner jsontext.Value `json:"inner,omitzero"`
	// Counted is what the unit under way has deleted so far; After a listing's cursor.
	Counted int64  `json:"counted,omitzero"`
	After   string `json:"after,omitzero"`
	// Hooks are the counts of the units done.
	Hooks          []HookCount `json:"hooks,omitzero"`
	KeyDestroyedAt time.Time   `json:"keyDestroyedAt,omitzero"`
}

// takeUp finds the unit to work on, the first whose key is not among those done, and len(keys) when
// all are. What the checkpoint holds of a unit that is not this one is dropped: that one begins again.
func (cp *transitionCheckpoint) takeUp(keys []string) int {
	if len(cp.Done) == 0 {
		// written by a version that kept an index: the counts name the units done
		for _, h := range cp.Hooks {
			cp.Done = append(cp.Done, unitKey(h.Point, h.Name))
		}
	}
	i := firstNotIn(keys, cp.Done)
	if i < len(keys) && cp.At != keys[i] {
		if cp.At != "" {
			cp.Inner, cp.Counted, cp.After = nil, 0, ""
		}
		cp.At = keys[i]
	}
	return i
}

// finished marks the unit under way as done.
func (cp *transitionCheckpoint) finished(count HookCount) {
	cp.Hooks = append(cp.Hooks, count)
	cp.Done = append(cp.Done, cp.At)
	cp.Unit, cp.At, cp.Inner, cp.Counted, cp.After = len(cp.Done), "", nil, 0, ""
}

func unitKey(point, name string) string { return point + " " + name }

func firstNotIn(keys, done []string) int {
	for i, k := range keys {
		if !slices.Contains(done, k) {
			return i
		}
	}
	return len(keys)
}

type transitionResult struct {
	Hooks []HookCount `json:"hooks"`
}

type unitKind int

const (
	unitHook unitKind = iota + 1
	unitDataKey
	unitRunObjects
	unitRunPrefix
	unitTable
	unitPrefix
)

// unit is one piece of a transition's work, in the order of the purge (contract section 9.4).
type unit struct {
	kind   unitKind
	hook   *hook
	table  frameworkTable
	prefix purgePrefix
	// store is the store of a unitRunPrefix
	store string
}

// key names the unit in a checkpoint. It is the point and name of its count, and for a prefix also
// the prefix, because a store can have several.
func (u unit) key(client fw.ClientID) string {
	switch u.kind {
	case unitHook:
		return unitKey(u.hook.point.String(), u.hook.name)
	case unitDataKey:
		return unitKey("key", "data-key")
	case unitRunObjects:
		return unitKey("framework", "fw_long_runs:objects")
	case unitRunPrefix:
		return unitKey("objects", "long-runs:"+u.store)
	case unitTable:
		return unitKey("framework", u.table.name)
	case unitPrefix:
		return unitKey("objects", "objects:"+u.prefix.store+" "+u.prefix.of(client))
	}
	return ""
}

// frameworkTable is a framework table that holds rows per client, deleted by the purge (contract
// section 9.4, step 6). The tables kept by a retention of their own (outbox_messages,
// fw_dispatch_once, fw_push_log, fw_push_outbox) are left to it (section 9.6).
type frameworkTable struct {
	name   string
	delete string
}

var frameworkTables = []frameworkTable{
	{name: "fw_long_runs", delete: "DELETE FROM fw_long_runs WHERE id IN (SELECT id FROM fw_long_runs WHERE client_id = $1 AND id <> $2 LIMIT 1000)"},
	{name: "fw_client_settings", delete: "DELETE FROM fw_client_settings WHERE client_id = $1 AND $2 <> ''"},
	{name: "fw_feature_flag_overrides", delete: "DELETE FROM fw_feature_flag_overrides WHERE ctid IN (SELECT ctid FROM fw_feature_flag_overrides WHERE client_id = $1 AND $2 <> '' LIMIT 1000)"},
	{name: "fw_document_links", delete: "DELETE FROM fw_document_links WHERE id IN (SELECT id FROM fw_document_links WHERE client_id = $1 AND $2 <> '' LIMIT 1000)"},
	{name: "fw_idempotency_keys", delete: "DELETE FROM fw_idempotency_keys WHERE ctid IN (SELECT ctid FROM fw_idempotency_keys WHERE client_id = $1 AND $2 <> '' LIMIT 1000)"},
}

// FrameworkTables are the framework tables whose rows of the client the purge deletes.
func FrameworkTables() []string {
	out := make([]string, len(frameworkTables))
	for i, t := range frameworkTables {
		out[i] = t.name
	}
	return out
}

func (r *Registry) exportPrefix(client fw.ClientID) string {
	return "clients/" + client.String() + "/exports/"
}

// unitsOf lists the work of a transition.
func (r *Registry) unitsOf(transition string, client fw.ClientID) []unit {
	var out []unit
	hooks := func(p hookPoint) {
		for _, h := range r.hooksAt(p) {
			out = append(out, unit{kind: unitHook, hook: h})
		}
	}
	switch transition {
	case transitionOnboard:
		hooks(pointOnboard)
	case transitionSuspend:
		hooks(pointSuspend)
	case transitionResume:
		hooks(pointResume)
	case transitionPurge:
		hooks(pointBeforeErase)
		if r.protector != nil {
			out = append(out, unit{kind: unitDataKey})
		}
		hooks(pointPurge)
		out = append(out, unit{kind: unitRunObjects})
		if stores := r.resultStores(); stores != nil {
			for _, name := range stores.Names() {
				out = append(out, unit{kind: unitRunPrefix, store: name})
			}
		}
		for _, t := range frameworkTables {
			out = append(out, unit{kind: unitTable, table: t})
		}
		for _, p := range r.prefixes {
			out = append(out, unit{kind: unitPrefix, prefix: p})
		}
		if r.exportStore != "" {
			store := r.exportStore
			out = append(out, unit{kind: unitPrefix, prefix: purgePrefix{store: store, of: r.exportPrefix}})
		}
	}
	return out
}

// transitionStep is the step function of the kind client-lifecycle: one unit of work of the
// transition per step, and in the last step the change of the row.
func (r *Registry) transitionStep(ctx context.Context, cx fw.Context, s *longrun.Step[transitionParams, transitionCheckpoint, transitionResult]) (longrun.Outcome[transitionCheckpoint, transitionResult], error) {
	var none longrun.Outcome[transitionCheckpoint, transitionResult]
	row, version, found, err := readRow(ctx, s.Tx.Conn(), cx.Client(), false)
	if err != nil {
		return none, err
	}
	if !found || row.RunID != s.Run {
		// the row moved on (a failure was recorded, or the client is new): nothing to do
		return s.Done(transitionResult{}), nil
	}
	cp := s.Checkpoint
	units := r.unitsOf(s.Params.Transition, cx.Client())
	keys := make([]string, len(units))
	for i, u := range units {
		keys[i] = u.key(cx.Client())
	}
	at := cp.takeUp(keys)
	progress := func() longrun.Progress {
		return longrun.Progress{Done: int64(min(len(cp.Done), len(units))), Total: int64(len(units))}
	}
	if at >= len(units) {
		return r.finishRun(ctx, cx, s, row, version, cp)
	}
	u := units[at]
	next := func(count HookCount) longrun.Outcome[transitionCheckpoint, transitionResult] {
		cp.finished(count)
		return s.Continue(cp, progress())
	}
	switch u.kind {
	case unitHook:
		out, err := u.hook.call(ctx, cx, hookInput{client: row, tx: s.Tx, checkpoint: cp.Inner, run: s.Run, number: s.Number})
		if err != nil {
			if fe, ok := errors.AsType[*fatalError](err); ok {
				return s.Fail(errorCode(fe.code), "The client's transition could not be completed."), nil
			}
			return none, err
		}
		switch out.kind {
		case outcomeContinue:
			cp.Inner = out.checkpoint
			return s.Continue(cp, progress()), nil
		case outcomeFail:
			return s.Fail(errorCode(out.code), out.message), nil
		case outcomeDone:
		}
		if out.count.Remaining > out.count.Kept {
			return s.Fail(usecase.MustErrorCode("PURGE_INCOMPLETE"), "A purge hook left rows it did not account for as kept."), nil
		}
		return next(out.count), nil
	case unitDataKey:
		d, err := r.protector.Destroy(ctx, cx)
		if err != nil {
			return none, err
		}
		cp.KeyDestroyedAt = d.At
		return next(HookCount{Name: "data-key", Point: "key", Count: 1}), nil
	case unitRunObjects:
		n, done, err := r.deleteRunObjects(ctx, cx, s.Tx, s.Run)
		if err != nil {
			return none, err
		}
		cp.Counted += n
		if done {
			return next(HookCount{Name: "fw_long_runs:objects", Point: "framework", Count: cp.Counted}), nil
		}
		return s.Continue(cp, progress()), nil
	case unitRunPrefix:
		n, after, err := r.deleteRunPrefixPage(ctx, u.store, cx.Client(), cp.After)
		if err != nil {
			return none, err
		}
		cp.Counted += n
		if after == "" {
			return next(HookCount{Name: "long-runs:" + u.store, Point: "objects", Count: cp.Counted}), nil
		}
		cp.After = after
		return s.Continue(cp, progress()), nil
	case unitTable:
		var exists bool
		if err := s.Tx.Conn().QueryRow(ctx, "SELECT to_regclass($1) IS NOT NULL", u.table.name).Scan(&exists); err != nil {
			return none, err
		}
		if !exists {
			return next(HookCount{Name: u.table.name, Point: "framework"}), nil
		}
		tag, err := s.Tx.Conn().Exec(ctx, u.table.delete, cx.Client().String(), s.Run)
		if err != nil {
			return none, err
		}
		cp.Counted += tag.RowsAffected()
		if tag.RowsAffected() < batch {
			return next(HookCount{Name: u.table.name, Point: "framework", Count: cp.Counted}), nil
		}
		return s.Continue(cp, progress()), nil
	case unitPrefix:
		n, after, err := r.deletePrefixPage(ctx, u.prefix, cx.Client(), cp.After)
		if err != nil {
			return none, err
		}
		cp.Counted += n
		if after == "" {
			return next(HookCount{Name: "objects:" + u.prefix.store, Point: "objects", Count: cp.Counted}), nil
		}
		cp.After = after
		return s.Continue(cp, progress()), nil
	}
	return none, fmt.Errorf("clientlifecycle: unknown unit of work %d", u.kind)
}

// errorCode is the code of a run that fails for good, HOOK_FAILED when code is not one.
func errorCode(code string) usecase.ErrorCode {
	if c, err := usecase.ParseErrorCode(code); err == nil {
		return c
	}
	return usecase.MustErrorCode("HOOK_FAILED")
}

// finishRun is the last step of a transition's run: the change of the row, in the step's
// transaction.
func (r *Registry) finishRun(ctx context.Context, cx fw.Context, s *longrun.Step[transitionParams, transitionCheckpoint, transitionResult], row Client, version int64, cp transitionCheckpoint) (longrun.Outcome[transitionCheckpoint, transitionResult], error) {
	var none longrun.Outcome[transitionCheckpoint, transitionResult]
	committed, err := r.uc.finish.RunJoined(ctx, cx, command{
		Client: cx.Client(), Run: s.Run, Transition: s.Params.Transition, KeyDestroyedAt: cp.KeyDestroyedAt, Hooks: cp.Hooks,
	}, s.Tx)
	if err != nil {
		return none, err
	}
	if ev, ok := committed.Event(); ok {
		r.changed(ctx, cx.Client(), ev.From, ev.State, "run")
	} else {
		// no change of state: the run's mark is cleared without a use case
		row.RunID, row.UpdatedAt = "", r.clock.Now()
		if row.Failures > 0 {
			// the failure was the run's: it is over (a failure of another kind stays for an operator)
			row.FailureCode, row.FailureAt, row.Failures = "", time.Time{}, 0
		}
		if s.Params.Transition == transitionOnboard && row.OnboardedAt.IsZero() {
			row.OnboardedAt = row.UpdatedAt // adopted ACTIVE: its onboarding hooks have now run
		}
		if ok, err := rewrite(ctx, s.Tx.Conn(), row, version); err != nil {
			return none, err
		} else if !ok {
			return none, errors.New("clientlifecycle: the client's row changed while its run ended; the step is repeated")
		}
	}
	r.forget(cx.Client())
	return s.Done(transitionResult{Hooks: cp.Hooks}), nil
}

// resultStores are the stores the long runs' result objects are in: the long-run module's
// (longrun.WithObjectStores), or the module's own when the long-run module was given none.
func (r *Registry) resultStores() *objectstore.Stores {
	if r.runs != nil {
		if s := r.runs.ObjectStores(); s != nil {
			return s
		}
	}
	return r.stores
}

// deleteRunObjects deletes one batch of the result objects of the client's long runs found through
// their records, whatever their keys (an object written before the key had a client segment, or
// under a key of the application's own), and those records. What a dropped partition took the
// record of is found by its key's prefix (deleteRunPrefixPage).
func (r *Registry) deleteRunObjects(ctx context.Context, cx fw.Context, tx *database.Tx, current string) (int64, bool, error) {
	rows, err := tx.Conn().Query(ctx, `SELECT id, result_store, result_key FROM fw_long_runs
		WHERE client_id = $1 AND id <> $2 AND result_key IS NOT NULL ORDER BY id LIMIT 100`, cx.Client().String(), current)
	if err != nil {
		return 0, false, err
	}
	type obj struct{ id, store, key string }
	var objs []obj
	for rows.Next() {
		var o obj
		if err := rows.Scan(&o.id, &o.store, &o.key); err != nil {
			rows.Close()
			return 0, false, err
		}
		objs = append(objs, o)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, false, err
	}
	ids := make([]string, 0, len(objs))
	stores := r.resultStores()
	for _, o := range objs {
		if stores == nil {
			return 0, false, errors.New("clientlifecycle: a long run of the client has a result object, and neither module was given the object stores (longrun.WithObjectStores, clientlifecycle.ObjectStores)")
		}
		store, err := stores.Get(o.store)
		if err != nil {
			return 0, false, err
		}
		if err := store.Delete(ctx, o.key); err != nil {
			return 0, false, err
		}
		ids = append(ids, o.id)
	}
	if len(ids) > 0 {
		if _, err := tx.Conn().Exec(ctx, "DELETE FROM fw_long_runs WHERE client_id = $1 AND id = ANY($2)", cx.Client().String(), ids); err != nil {
			return 0, false, err
		}
	}
	return int64(len(ids)), len(objs) < 100, nil
}

// deleteRunPrefixPage deletes one page of the client's result objects under
// long-runs/{client}/ (longrun.ObjectPrefix) in one store, the objects whose records a dropped
// partition took, and answers the cursor of the next page, "" when the listing is complete. A store
// that cannot list has nothing found this way: its result objects are deleted through their records
// only.
func (r *Registry) deleteRunPrefixPage(ctx context.Context, name string, client fw.ClientID, after string) (int64, string, error) {
	store, err := r.resultStores().Get(name)
	if err != nil {
		return 0, "", err
	}
	prefix := longrun.ObjectPrefix(client)
	if msg := checkPrefix(prefix, client); msg != "" {
		return 0, "", fatal("PURGE_PREFIX_INVALID", errors.New(msg))
	}
	n, next, err := deletePage(ctx, store, prefix, after)
	if errors.Is(err, objectstore.ErrUnsupported) {
		return 0, "", nil
	}
	return n, next, err
}

// deletePrefixPage deletes one page of the keys under a client's purge prefix and answers the
// cursor of the next page, "" when the listing is complete.
func (r *Registry) deletePrefixPage(ctx context.Context, p purgePrefix, client fw.ClientID, after string) (int64, string, error) {
	if r.stores == nil {
		return 0, "", errors.New("clientlifecycle: no object stores")
	}
	store, err := r.stores.Get(p.store)
	if err != nil {
		return 0, "", err
	}
	prefix := p.of(client)
	if msg := checkPrefix(prefix, client); msg != "" {
		return 0, "", fatal("PURGE_PREFIX_INVALID", errors.New(msg))
	}
	return deletePage(ctx, store, prefix, after)
}

// deletePage deletes one page of the keys under prefix in store, a prefix that ends with "/" after
// the client's segment, and answers the cursor of the next page, "" when the listing is complete.
func deletePage(ctx context.Context, store objectstore.Store, prefix, after string) (int64, string, error) {
	page, err := objectstore.List(ctx, store, objectstore.ListOptions{Prefix: prefix, After: after, Limit: batch})
	if err != nil {
		return 0, "", err
	}
	for _, e := range page.Entries {
		if err := store.Delete(ctx, e.Key); err != nil {
			return 0, "", err
		}
	}
	return int64(len(page.Entries)), page.Next, nil
}

// ---- the proof -------------------------------------------------------------------------------

var proofPrefix = fw.MustIDPrefix("cpg")

// PurgeRecord is a proof of a completed purge (contract section 9.5), a row of fw_client_purges.
type PurgeRecord struct {
	ID             string      `json:"id"`
	Client         string      `json:"client"`
	PlatformID     string      `json:"platformId"`
	OffboardingID  string      `json:"offboardingId"`
	AnnouncedAt    time.Time   `json:"announcedAt"`
	OffboardDate   time.Time   `json:"offboardDate"`
	ExportRunID    string      `json:"exportRunId,omitzero"`
	ExportedAt     time.Time   `json:"exportedAt,omitzero"`
	PurgeRunID     string      `json:"purgeRunId"`
	PurgeStartedAt time.Time   `json:"purgeStartedAt"`
	KeyDestroyedAt time.Time   `json:"keyDestroyedAt,omitzero"`
	PurgedAt       time.Time   `json:"purgedAt"`
	NoCopyAfter    time.Time   `json:"noCopyAfter"`
	Hooks          []HookCount `json:"hooks"`
	ForcedBy       string      `json:"forcedBy,omitzero"`
	ReportedAt     time.Time   `json:"reportedAt,omitzero"`
}

func (r *Registry) proofOf(c Client, cmd command, now time.Time) PurgeRecord {
	noCopy := now.Add(r.backupRetention)
	if !c.KeyDestroyedAt.IsZero() {
		noCopy = later(noCopy, c.KeyDestroyedAt.Add(KeyErasureWait))
	}
	forced := c.PurgeForcedBy
	if forced == "" {
		forced = c.DateConfirmedBy
	}
	hooks := cmd.Hooks
	if hooks == nil {
		hooks = []HookCount{}
	}
	return PurgeRecord{
		ID: r.ids.Prefixed(proofPrefix), Client: c.Code.String(), PlatformID: c.PlatformID, OffboardingID: c.OffboardingID,
		AnnouncedAt: c.OffboardingAnnouncedAt, OffboardDate: c.OffboardDate, ExportRunID: c.ExportRunID, ExportedAt: c.ExportedAt,
		PurgeRunID: cmd.Run, PurgeStartedAt: c.PurgeStartedAt, KeyDestroyedAt: c.KeyDestroyedAt, PurgedAt: now,
		NoCopyAfter: noCopy, Hooks: hooks, ForcedBy: forced,
	}
}

func later(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

// proofs writes a proof in the plan of the purge's last step.
type proofs struct{}

func (proofs) Append(ctx context.Context, tx *database.Tx, p PurgeRecord) error {
	hooks, err := json.Marshal(p.Hooks)
	if err != nil {
		return err
	}
	_, err = tx.Conn().Exec(ctx, `INSERT INTO fw_client_purges (id, client_id, platform_id, offboarding_id, announced_at,
		offboard_date, export_run_id, exported_at, purge_run_id, purge_started_at, key_destroyed_at, purged_at,
		no_copy_after, hooks, forced_by, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $12)`,
		p.ID, p.Client, p.PlatformID, p.OffboardingID, p.AnnouncedAt, p.OffboardDate, text(p.ExportRunID), when(p.ExportedAt),
		p.PurgeRunID, p.PurgeStartedAt, when(p.KeyDestroyedAt), p.PurgedAt, p.NoCopyAfter, string(hooks), text(p.ForcedBy))
	return err
}

const proofColumns = `id, client_id, platform_id, offboarding_id, announced_at, offboard_date, coalesce(export_run_id, ''),
	exported_at, purge_run_id, purge_started_at, key_destroyed_at, purged_at, no_copy_after, hooks::text,
	coalesce(forced_by, ''), reported_at`

func scanProof(s scanner) (PurgeRecord, error) {
	var (
		p                       PurgeRecord
		exported, key, reported *time.Time
		hooks                   string
	)
	if err := s.Scan(&p.ID, &p.Client, &p.PlatformID, &p.OffboardingID, &p.AnnouncedAt, &p.OffboardDate, &p.ExportRunID,
		&exported, &p.PurgeRunID, &p.PurgeStartedAt, &key, &p.PurgedAt, &p.NoCopyAfter, &hooks, &p.ForcedBy, &reported); err != nil {
		return PurgeRecord{}, err
	}
	for dst, src := range map[*time.Time]*time.Time{&p.ExportedAt: exported, &p.KeyDestroyedAt: key, &p.ReportedAt: reported} {
		if src != nil {
			*dst = src.UTC()
		}
	}
	p.AnnouncedAt, p.OffboardDate, p.PurgeStartedAt = p.AnnouncedAt.UTC(), p.OffboardDate.UTC(), p.PurgeStartedAt.UTC()
	p.PurgedAt, p.NoCopyAfter = p.PurgedAt.UTC(), p.NoCopyAfter.UTC()
	if err := json.Unmarshal([]byte(hooks), &p.Hooks); err != nil {
		return PurgeRecord{}, err
	}
	return p, nil
}

// Proofs returns the proofs of the purges of a client, newest first.
func (r *Registry) Proofs(ctx context.Context, client fw.ClientID) ([]PurgeRecord, error) {
	rows, err := r.db.Pool().Query(ctx, "SELECT "+proofColumns+" FROM fw_client_purges WHERE client_id = $1 ORDER BY id DESC", client.String())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PurgeRecord
	for rows.Next() {
		p, err := scanProof(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// ---- the module's own jobs -------------------------------------------------------------------

// Job is the payload of a dispatch job of the module to its own endpoint: the purge timer, the
// clean-up of a cancelled offboarding's export, and the report of a purge.
type Job struct {
	Kind          string `json:"kind"`
	OffboardingID string `json:"offboardingId,omitzero"`
	ProofID       string `json:"proofId,omitzero"`
}

// The kinds of the module's jobs.
const (
	JobPurge   = "purge"
	JobCleanup = "cleanup"
	JobReport  = "report"
)

func (r *Registry) job(kind string, payload Job, opts ...usecase.JobOption) (usecase.DispatchJob, error) {
	_, app, target := r.platform()
	if target == "" {
		return usecase.DispatchJob{}, errors.New("clientlifecycle: nothing delivers the module's jobs: call logres.ServeClientLifecycle in the build function")
	}
	return usecase.NewDispatchJob(app+":client-lifecycle:"+kind, target, append([]usecase.JobOption{usecase.JSONPayload(payload)}, opts...)...)
}

// purgeTimer is the durable timer of an offboarding's purge (contract section 9.3). The offboarding's
// id is unique on the platform, so it alone keys the timer.
func (r *Registry) purgeTimer(c Client, suffix string) (usecase.DispatchJob, error) {
	return r.job(JobPurge, Job{Kind: JobPurge, OffboardingID: c.OffboardingID},
		usecase.IdempotencyKey("client-lifecycle:purge:"+c.OffboardingID+suffix),
		usecase.ScheduledFor(c.PurgeAt), usecase.ExternalID(c.OffboardingID))
}

func (r *Registry) cleanupJob(c Client) (usecase.DispatchJob, bool, error) {
	if r.exportStore == "" {
		return usecase.DispatchJob{}, false, nil
	}
	j, err := r.job(JobCleanup, Job{Kind: JobCleanup})
	return j, err == nil, err
}

func (r *Registry) reportJob(c Client, proof string) (usecase.DispatchJob, error) {
	return r.job(JobReport, Job{Kind: JobReport, OffboardingID: c.OffboardingID, ProofID: proof},
		usecase.IdempotencyKey("client-lifecycle:report:"+proof))
}
