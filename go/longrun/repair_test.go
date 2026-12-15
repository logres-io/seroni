package longrun_test

import (
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/longrun"
)

// ---- the repair loop --------------------------------------------------------------------------------

func (r *rig) repair() int {
	r.t.Helper()
	n, err := r.runs.Repair(r.t.Context())
	if err != nil {
		r.t.Fatalf("repair: %v", err)
	}
	return n
}

func TestTheRepairEndsARunNothingEndedAtItsDeadlineOnceAndLeavesEveryOtherRunAlone(t *testing.T) {
	// a time limit of 30 minutes (the kind's) and a grace of 10 (the default); every step is a delivery
	r := newRig(t, rigOptions{env: map[string]string{"LONGRUN_DELIVERY_BUDGET": "0s"}})
	acmeCy, globexBo := cxOf("acme", "usr_cy"), cxOf("globex", "usr_bo")

	// a run that finished in time
	finished := r.startExport(acmeAnn, 2)
	r.deliverAll()
	done := r.read(acmeAnn, finished)
	if done.State != longrun.Succeeded {
		t.Fatalf("finished: %+v", done)
	}
	// two runs the platform lost: one before any delivery, one after its first step
	lostQueued := r.startExport(acmeAnn, 3)
	lostRunning := r.startExport(acmeCy, 3)
	for _, j := range r.jobs() {
		if j.Delivery.Run == lostRunning && !j.Delivery.Deadline {
			if _, err := r.platform.Deliver(t.Context(), j); err != nil {
				t.Fatal(err)
			}
		}
	}
	if run := r.read(acmeCy, lostRunning); run.State != longrun.Running || run.Steps != 1 {
		t.Fatalf("the run lost after a step: %+v", run)
	}
	// a run a delivery is working on when the pass comes by: the test holds its lock as a step does
	busy := r.startExport(globexAl, 3)

	// 35 minutes on: the deadline of the three passed five minutes ago, which is inside the grace.
	// The timer may only be late, so the repair ends nothing.
	r.clock.Advance(35 * time.Minute)
	if n := r.repair(); n != 0 {
		t.Fatalf("a pass inside the grace ended %d runs", n)
	}
	// a run started now (deadline 1:05) is overdue by five minutes at the pass below: inside the grace too
	inGrace := r.startExport(globexBo, 3)

	// 1:10 after the start: the three are 40 minutes past their deadline, the last one five
	r.clock.Advance(35 * time.Minute)
	held, err := r.db.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = held.Rollback(t.Context()) }()
	if _, err := held.Exec(t.Context(), "SELECT pg_advisory_xact_lock(hashtextextended('fw-long-run:' || $1, 0))", busy); err != nil {
		t.Fatal(err)
	}
	now := r.clock.Now()
	if n := r.repair(); n != 2 {
		t.Fatalf("the pass ended %d runs, expected the two lost ones", n)
	}
	for _, c := range []struct {
		cx    fw.Context
		id    string
		steps int
	}{{acmeAnn, lostQueued, 0}, {acmeCy, lostRunning, 1}} {
		run := r.read(c.cx, c.id)
		if run.State != longrun.Failed || run.ErrorCode != longrun.CodeTimedOut || run.Steps != c.steps || !run.FinishedAt.Equal(now) || run.ErrorMessage == "" {
			t.Fatalf("repaired run: %+v", run)
		}
		// the same ending as the timer's: one end event, by the repair's principal, with the run's correlation id
		event := r.endedEvent(c.id)
		if e := event.ended(t); e.State != longrun.Failed || e.ErrorCode != longrun.CodeTimedOut || !e.FinishedAt.Equal(now) {
			t.Fatalf("the end event of a repaired run: %+v", e)
		}
		if event.CorrelationID != c.cx.Correlation().String() || event.principal() != longrun.RepairPrincipal {
			t.Fatalf("the envelope of a repaired run's event: %+v", event)
		}
		// one line per repaired run, with ids only
		if !strings.Contains(r.logs.String(), `level=WARN msg="long run repaired: nothing had ended it at its deadline, so its dispatch jobs were lost" module=longrun run=`+c.id+` kind=orders-export client=acme`) {
			t.Fatalf("no repair line for %s:\n%s", c.id, r.logs.String())
		}
	}
	if got := r.metric("fw_longrun_repaired_total", "orders-export"); got != 2 {
		t.Fatalf("fw_longrun_repaired_total: %v", got)
	}
	if got := r.metric("fw_longrun_finished_total", "orders-export", "FAILED"); got != 2 {
		t.Fatalf("fw_longrun_finished_total FAILED: %v", got)
	}
	// left alone: the finished run, the one inside the grace, the one being worked on
	if after := r.read(acmeAnn, finished); after.State != longrun.Succeeded || !after.UpdatedAt.Equal(done.UpdatedAt) {
		t.Fatalf("the finished run changed: %+v", after)
	}
	if run := r.read(globexBo, inGrace); run.State != longrun.Queued {
		t.Fatalf("the run inside the grace: %+v", run)
	}
	if run := r.read(globexAl, busy); run.State != longrun.Queued || len(r.endedEvents(busy)) != 0 {
		t.Fatalf("the run a delivery holds: %+v", run)
	}

	// a second pass finds nothing to do: a run is repaired once
	if n := r.repair(); n != 0 {
		t.Fatalf("a second pass ended %d runs", n)
	}
	if got := r.metric("fw_longrun_repaired_total", "orders-export"); got != 2 {
		t.Fatalf("fw_longrun_repaired_total after a second pass: %v", got)
	}
	// the delivery lets go without ending the run: the next pass ends it
	if err := held.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := r.repair(); n != 1 {
		t.Fatalf("the pass after the delivery let go ended %d runs", n)
	}
	if run := r.read(globexAl, busy); run.State != longrun.Failed || run.ErrorCode != longrun.CodeTimedOut {
		t.Fatalf("the run once free: %+v", run)
	}
	// the lost jobs turn up after all: they find the runs ended and change nothing
	r.deliverAll()
	for _, id := range []string{lostQueued, lostRunning, busy} {
		if n := len(r.endedEvents(id)); n != 1 {
			t.Fatalf("end events of %s after its late jobs: %d", id, n)
		}
	}
}

func TestTwoReplicasThatRepairAtOnceEndEachRunOnce(t *testing.T) {
	a := newRig(t, rigOptions{})
	b := newRig(t, rigOptions{dbURL: a.dbURL})
	var ids []string
	clients := []string{"acme", "globex", "initech", "umbrella", "hooli"}
	for _, c := range clients {
		for range 2 { // the kind's limit: two active runs per client
			ids = append(ids, a.startExport(cxOf(c, "usr_ann"), 3))
		}
	}
	a.clock.Advance(2 * time.Hour)
	b.clock.Advance(2 * time.Hour)

	var wg sync.WaitGroup
	counts := make([]int, 2)
	errs := make([]error, 2)
	for i, replica := range []*rig{a, b} {
		wg.Go(func() { counts[i], errs[i] = replica.runs.Repair(t.Context()) })
	}
	wg.Wait()
	if errs[0] != nil || errs[1] != nil {
		t.Fatalf("repair: %v %v", errs[0], errs[1])
	}
	// a run one replica holds is left by the other, so a second pass may be needed; it ends the rest
	rest := a.repair()
	if total := counts[0] + counts[1] + rest; total != len(ids) {
		t.Fatalf("the replicas ended %d + %d + %d runs, expected %d in all", counts[0], counts[1], rest, len(ids))
	}
	if got := a.metric("fw_longrun_repaired_total", "orders-export") + b.metric("fw_longrun_repaired_total", "orders-export"); got != float64(len(ids)) {
		t.Fatalf("fw_longrun_repaired_total of both replicas: %v", got)
	}
	for i, id := range ids {
		run := a.read(cxOf(clients[i/2], "usr_ann"), id)
		if run.State != longrun.Failed || run.ErrorCode != longrun.CodeTimedOut {
			t.Fatalf("run %s: %+v", id, run)
		}
		if n := len(a.endedEvents(id)); n != 1 {
			t.Fatalf("run %s has %d end events", id, n)
		}
	}
	if n := a.repair() + b.repair(); n != 0 {
		t.Fatalf("another pass ended %d runs", n)
	}
}

func TestTheRepairLoopRunsBehindItsLockSoOneReplicaLooks(t *testing.T) {
	// a run whose jobs are lost, two hours old
	seed := newRig(t, rigOptions{})
	id := seed.startExport(acmeAnn, 3)
	later := t0.Add(2 * time.Hour)

	// something else holds the loop's lock: neither replica's pass runs, and the run stays as it is
	shared := locks.NewMemoryStore(seed.clock)
	seed.clock.Set(later)
	holder := locks.New(shared, locks.WithClock(seed.clock))
	key, err := locks.ServiceKey(longrun.RepairLockName)
	if err != nil {
		t.Fatal(err)
	}
	acq, err := holder.Acquire(t.Context(), key, time.Hour, 0)
	if err != nil {
		t.Fatal(err)
	}
	lease, ok := acq.(locks.Acquired)
	if !ok {
		t.Fatalf("could not take the lock: %T", acq)
	}
	loopOn := map[string]string{"LONGRUN_REPAIR_INTERVAL": "1h"}
	a := newRig(t, rigOptions{dbURL: seed.dbURL, at: later, lockStore: shared, env: loopOn})
	b := newRig(t, rigOptions{dbURL: seed.dbURL, at: later, lockStore: shared, env: loopOn})
	skipped := func(r *rig) float64 { return r.metric("fw_background_runs_total", longrun.RepairLoopName, "skipped") }
	eventually(t, "the first pass of both replicas to be skipped", func() bool { return skipped(a) == 1 && skipped(b) == 1 })
	if run := seed.read(acmeAnn, id); run.State != longrun.Queued {
		t.Fatalf("a replica repaired without the lock: %+v", run)
	}
	if got := a.metric("fw_longrun_repaired_total", "orders-export") + b.metric("fw_longrun_repaired_total", "orders-export"); got != 0 {
		t.Fatalf("fw_longrun_repaired_total without the lock: %v", got)
	}

	// the lock is free: the replica that starts now takes it for its first pass and ends the run
	if ok, err := holder.Release(t.Context(), lease.Lease); err != nil || !ok {
		t.Fatal(ok, err)
	}
	c := newRig(t, rigOptions{dbURL: seed.dbURL, at: later, lockStore: shared, env: loopOn})
	eventually(t, "the replica that holds the lock to repair the run", func() bool {
		return c.metric("fw_longrun_repaired_total", "orders-export") == 1
	})
	if run := seed.read(acmeAnn, id); run.State != longrun.Failed || run.ErrorCode != longrun.CodeTimedOut {
		t.Fatalf("after the pass: %+v", run)
	}
	if got := c.metric("fw_background_runs_total", longrun.RepairLoopName, "success"); got != 1 {
		t.Fatalf("the loop's successful runs: %v", got)
	}
	if n := len(seed.endedEvents(id)); n != 1 {
		t.Fatalf("end events: %d", n)
	}
}

func TestTheRepairLoopIsOffAtZeroAndItsSettingsAreChecked(t *testing.T) {
	// the rig's default is 0s: no loop, so no health check of one
	r := newRig(t, rigOptions{})
	for _, c := range r.boot.HealthReport(t.Context()).Results {
		if strings.Contains(c.Name, longrun.RepairLoopName) {
			t.Fatalf("a repair loop although longrun.repair-interval is 0s: %+v", c)
		}
	}
	on := newRig(t, rigOptions{env: map[string]string{"LONGRUN_REPAIR_INTERVAL": "1h"}})
	found := false
	for _, c := range on.boot.HealthReport(t.Context()).Results {
		found = found || c.Name == "background:"+longrun.RepairLoopName
	}
	if !found {
		t.Fatalf("no health check of the repair loop: %+v", on.boot.HealthReport(t.Context()).Results)
	}
	_, err := tryRig(t, rigOptions{env: map[string]string{"LONGRUN_REPAIR_INTERVAL": "30s", "LONGRUN_REPAIR_GRACE": "10s"}})
	if got := problemsOf(err); err == nil || !strings.Contains(got, "longrun.repair-interval") || !strings.Contains(got, "must be 0s (off) or from 1m to 24h") ||
		!strings.Contains(got, "longrun.repair-grace") {
		t.Fatalf("bad settings: %v", got)
	}
}

func TestTheRepairLookReadsTheActiveRunsThroughTheirIndexNotTheTable(t *testing.T) {
	r := newRig(t, rigOptions{})
	// one active run, and five thousand finished ones beside it in the same partition
	active := r.startExport(acmeAnn, 3)
	finished := r.startExport(globexAl, 1)
	r.deliverAll()
	ctx := t.Context()
	if _, err := r.db.Pool().Exec(ctx, `INSERT INTO fw_long_runs (id, client_id, kind, state, principal_id, correlation_id, created_at, updated_at, started_at, finished_at, deadline_at, params, result)
		SELECT id || lpad(g::text, 5, '0'), client_id, kind, state, principal_id, correlation_id, created_at, updated_at, started_at, finished_at, deadline_at, params, result
		FROM fw_long_runs, generate_series(1, 5000) g WHERE id = $1`, finished); err != nil {
		t.Fatal(err)
	}
	if _, err := r.db.Pool().Exec(ctx, "ANALYZE fw_long_runs"); err != nil {
		t.Fatal(err)
	}
	var partition string
	if err := r.db.Pool().QueryRow(ctx, "SELECT tableoid::regclass::text FROM fw_long_runs WHERE id = $1", active).Scan(&partition); err != nil {
		t.Fatal(err)
	}
	if n := r.count("SELECT count(*) FROM fw_long_runs WHERE tableoid = $1::regclass", partition); n < 5000 {
		t.Fatalf("the finished runs are not in the active run's partition %s: %d rows", partition, n)
	}
	rows, err := r.db.Pool().Query(ctx, "EXPLAIN "+longrun.SelectOverdue, r.clock.Now(), "", 100)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, line)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	text := strings.Join(plan, "\n")
	// the partial index of the active runs (fw_long_runs_active on the parent) on that partition
	var index string
	if err := r.db.Pool().QueryRow(ctx, `SELECT indexname FROM pg_indexes WHERE tablename = $1 AND indexdef LIKE '%WHERE%'`, partition).Scan(&index); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(text, index) || strings.Contains(text, "Seq Scan on "+partition) {
		t.Fatalf("the look does not read %s through %s:\n%s", partition, index, text)
	}
}
