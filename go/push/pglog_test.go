package push

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/partitions"
)

// The A1 log as a partitioned table (push contract amendment 18): the ids come from the row of
// fw_push_log_head, retention moves an edge and the partition manager drops the partitions.

// pgLogConns is the size of a pgLog's pool. database.Open keeps pgxpool's default, max(4, number
// of CPUs), so a test that holds more connections at once than that passes on a large machine and
// hangs on a 4-CPU CI runner: there the relay and three of the six prunes of
// TestPrunesAtOnceCountEachRemovedPushOnce held every connection, and waitingOnALock waited for one
// that never came free. A test holds at most pgLogConns - 1 connections at once, one being left
// for waitingOnALock.
const pgLogConns = 10

// pgLog is a PostgresLog on a database of its own, with the partition manager on clock.
type pgLog struct {
	t     *testing.T
	db    *database.DB
	log   *PostgresLog
	clock *fwtest.Clock
	parts *partitions.Partitions
}

func newPGLog(t *testing.T) *pgLog {
	t.Helper()
	dbURL := fwtest.NewDatabase(t).URL
	clock := fwtest.NewClock(begin)
	parts := logParts(t, dbURL, clock)
	u, err := url.Parse(dbURL)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Set("pool_max_conns", fmt.Sprint(pgLogConns))
	u.RawQuery = q.Encode()
	db, err := database.Open(t.Context(), "main", u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	return &pgLog{t: t, db: db, log: NewPostgresLog(db), clock: clock, parts: parts}
}

// outboxRows makes n rows to append, their data {"note":"<note><i>"}.
func outboxRows(note string, n int) []OutboxRow {
	rows := make([]OutboxRow, n)
	for i := range rows {
		rows[i] = OutboxRow{ID: int64(i + 1), Topic: "test:order:1", Type: "order.updated", Client: "acme", Data: fmt.Sprintf(`{"note":"%s%d"}`, note, i)}
	}
	return rows
}

// append logs n rows in a transaction of its own, stamped with the clock.
func (l *pgLog) append(note string, n int) {
	l.t.Helper()
	if err := pgx.BeginFunc(l.t.Context(), l.db.Pool(), func(tx pgx.Tx) error {
		return l.log.Append(l.t.Context(), tx, outboxRows(note, n), l.clock.Now())
	}); err != nil {
		l.t.Fatal(err)
	}
}

func (l *pgLog) int(sql string, args ...any) int64 {
	l.t.Helper()
	var n int64
	if err := l.db.Pool().QueryRow(l.t.Context(), sql, args...).Scan(&n); err != nil {
		l.t.Fatalf("%s: %v", sql, err)
	}
	return n
}

func (l *pgLog) latest() int64 {
	l.t.Helper()
	id, err := l.log.Latest(l.t.Context())
	if err != nil {
		l.t.Fatal(err)
	}
	return id
}

func (l *pgLog) trimmed() int64 {
	l.t.Helper()
	id, err := l.log.Trimmed(l.t.Context())
	if err != nil {
		l.t.Fatal(err)
	}
	return id
}

// ids returns the ids ReadAfter gives after after.
func (l *pgLog) ids(after int64) []int64 {
	l.t.Helper()
	entries, err := l.log.ReadAfter(l.t.Context(), after, 1000)
	if err != nil {
		l.t.Fatal(err)
	}
	return entryIDs(entries)
}

func entryIDs(entries []Entry) []int64 {
	out := make([]int64, len(entries))
	for i, e := range entries {
		out[i] = e.ID
	}
	return out
}

func (l *pgLog) prune(before time.Time) int64 {
	l.t.Helper()
	n, err := l.log.Prune(l.t.Context(), before)
	if err != nil {
		l.t.Fatal(err)
	}
	return n
}

// partitionNames lists the partitions attached to fw_push_log, sorted.
func (l *pgLog) partitionNames() []string {
	l.t.Helper()
	rows, err := l.db.Pool().Query(l.t.Context(),
		`SELECT c.relname::text FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'fw_push_log'::regclass ORDER BY 1`)
	if err != nil {
		l.t.Fatal(err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		l.t.Fatal(err)
	}
	return names
}

func sameIDs(got []int64, want ...int64) bool { return slices.Equal(got, want) }

// The declaration the application registers: by day on logged_at, three days ahead, a partition
// dropped once its day ended 24 hours ago. The partition manager accepts it and creates the day of
// the clock and the three after it.
func TestLogTableIsPartitionedByDayAndTheManagerCreatesItsPartitions(t *testing.T) {
	t.Parallel()
	tb := LogTable()
	if tb.Name != "fw_push_log" || tb.Interval != partitions.Day || tb.Ahead != 3 || tb.Database != "" ||
		tb.Retention.String() != "DropAfter(24h0m0s)" || tb.By != partitions.ByColumn("logged_at") {
		t.Errorf("LogTable() = %+v", tb)
	}
	l := newPGLog(t)
	if got, want := strings.Join(l.partitionNames(), " "), "fw_push_log_p20261108 fw_push_log_p20261109 fw_push_log_p20261110 fw_push_log_p20261111"; got != want {
		t.Errorf("partitions %s, want %s", got, want)
	}
	if !slices.Contains(l.parts.Tables(), "fw_push_log") {
		t.Errorf("tables %v", l.parts.Tables())
	}
	// a new database's check reads id > 0, and the head starts at 0
	var def string
	if err := l.db.Pool().QueryRow(t.Context(),
		`SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'fw_push_log_id_after_migration' AND conrelid = 'fw_push_log'::regclass`).Scan(&def); err != nil {
		t.Fatal(err)
	}
	if def != "CHECK ((id > 0))" {
		t.Errorf("check %q, want CHECK ((id > 0))", def)
	}
	if l.latest() != 0 || l.trimmed() != 0 {
		t.Errorf("a new log: latest %d, trimmed %d, want 0 and 0", l.latest(), l.trimmed())
	}
}

// waitingOnALock reports how many sessions of the database wait for a lock. It is the condition
// of a waitFor, which cannot stop a condition that blocks: it gives up after a few seconds, so a
// pool with no free connection fails the test instead of hanging it.
func (l *pgLog) waitingOnALock() int64 {
	l.t.Helper()
	ctx, cancel := context.WithTimeout(l.t.Context(), 5*time.Second)
	defer cancel()
	var n int64
	if err := l.db.Pool().QueryRow(ctx,
		`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&n); err != nil {
		l.t.Fatalf("count the sessions waiting on a lock (is a connection free in the pool of %d?): %v", pgLogConns, err)
	}
	return n
}

// Two relays that append at once: the second waits on the head row until the first commits, then
// takes the next ids. The ids are distinct, have no gap and follow the commit order.
func TestTwoRelaysAppendingAtOnceGetDistinctGaplessIDsInCommitOrder(t *testing.T) {
	t.Parallel()
	l := newPGLog(t)
	ctx := t.Context()
	first, err := l.db.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = first.Rollback(context.WithoutCancel(ctx)) }()
	if err := l.log.Append(ctx, first, outboxRows("a", 2), l.clock.Now()); err != nil {
		t.Fatal(err)
	}
	secondDone := make(chan error, 1)
	go func() {
		secondDone <- pgx.BeginFunc(ctx, l.db.Pool(), func(tx pgx.Tx) error {
			return l.log.Append(ctx, tx, outboxRows("b", 3), l.clock.Now())
		})
	}()
	waitFor(t, "the second relay to wait on the head row", func() bool { return l.waitingOnALock() == 1 })
	select {
	case err := <-secondDone:
		t.Fatalf("the second relay did not wait for the first: %v", err)
	default:
	}
	if got := l.ids(0); len(got) != 0 {
		t.Fatalf("nothing is committed yet, read %v", got)
	}
	if err := first.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-secondDone; err != nil {
		t.Fatal(err)
	}
	entries, err := l.log.ReadAfter(ctx, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var notes []string
	for _, e := range entries {
		notes = append(notes, e.Data)
	}
	if !sameIDs(entryIDs(entries), 1, 2, 3, 4, 5) {
		t.Errorf("ids %v, want 1 to 5", entryIDs(entries))
	}
	if got, want := strings.Join(notes, " "), `{"note":"a0"} {"note":"a1"} {"note":"b0"} {"note":"b1"} {"note":"b2"}`; got != want {
		t.Errorf("log %s, want the first relay's rows before the second's", got)
	}
	if l.latest() != 5 {
		t.Errorf("latest %d, want 5", l.latest())
	}
}

// A relay that rolls back gives its ids back (the counter is part of its transaction), so the next
// one leaves no gap; and many relays at once still give 1..n, each batch's ids together.
func TestRelayIDsHaveNoGapAfterARollbackAndUnderManyRelays(t *testing.T) {
	t.Parallel()
	l := newPGLog(t)
	ctx := t.Context()
	killed := errors.New("killed")
	err := pgx.BeginFunc(ctx, l.db.Pool(), func(tx pgx.Tx) error {
		if err := l.log.Append(ctx, tx, outboxRows("lost", 4), l.clock.Now()); err != nil {
			return err
		}
		return killed
	})
	if !errors.Is(err, killed) {
		t.Fatal(err)
	}
	if l.latest() != 0 {
		t.Fatalf("latest %d after a rollback, want 0", l.latest())
	}
	const relays, batch = 8, 5
	var wg sync.WaitGroup
	for i := range relays {
		wg.Go(func() {
			for j := range 3 {
				if err := pgx.BeginFunc(ctx, l.db.Pool(), func(tx pgx.Tx) error {
					return l.log.Append(ctx, tx, outboxRows(fmt.Sprintf("r%d.%d.", i, j), batch), l.clock.Now())
				}); err != nil {
					t.Error(err)
				}
			}
		})
	}
	wg.Wait()
	entries, err := l.log.ReadAfter(ctx, 0, 1000)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != relays*3*batch || l.latest() != int64(len(entries)) {
		t.Fatalf("%d entries, latest %d, want %d", len(entries), l.latest(), relays*3*batch)
	}
	for i, e := range entries {
		if e.ID != int64(i+1) {
			t.Fatalf("entry %d has id %d: the ids have a gap or repeat", i, e.ID)
		}
		// a batch's rows are together and in their order: the note ends with the row's place
		if !strings.HasSuffix(e.Data, fmt.Sprintf(`.%d"}`, i%batch)) {
			t.Fatalf("entry %d is %s: a batch was interleaved with another", i, e.Data)
		}
	}
}

// Prune moves the edge: the rows logged before it are hidden from every read, the newest row stays,
// the edge never moves back, and no row is deleted.
func TestPruneMovesTheEdgeHidesRowsKeepsTheNewestAndDeletesNothing(t *testing.T) {
	t.Parallel()
	l := newPGLog(t)
	l.append("a", 2) // ids 1, 2 at 12:00
	l.clock.Advance(time.Hour)
	l.append("b", 2) // ids 3, 4 at 13:00
	l.clock.Advance(time.Hour)
	l.append("c", 1) // id 5 at 14:00
	rows := func() int64 { return l.int(`SELECT count(*) FROM fw_push_log`) }

	if n := l.prune(begin); n != 0 || l.trimmed() != 0 { // logged_at < before: a row logged at the edge stays
		t.Fatalf("pruned %d, trimmed %d, want nothing before the first row", n, l.trimmed())
	}
	if n := l.prune(begin.Add(30 * time.Minute)); n != 2 {
		t.Fatalf("pruned %d, want the 2 rows of 12:00", n)
	}
	if l.trimmed() != 2 || l.latest() != 5 {
		t.Errorf("trimmed %d, latest %d, want 2 and 5", l.trimmed(), l.latest())
	}
	for _, after := range []int64{0, 1, 2} { // a removed row is not read, wherever the read starts
		if got := l.ids(after); !sameIDs(got, 3, 4, 5) {
			t.Errorf("after %d: %v, want 3 4 5", after, got)
		}
	}
	newest, err := l.log.Newest(t.Context(), 10)
	if err != nil || !sameIDs(entryIDs(newest), 3, 4, 5) {
		t.Errorf("newest %v (%v), want 3 4 5", entryIDs(newest), err)
	}
	if n := l.prune(begin.Add(30 * time.Minute)); n != 0 {
		t.Errorf("the same edge again pruned %d", n)
	}
	// every row is older than the edge: the newest stays
	if n := l.prune(begin.Add(10 * time.Hour)); n != 2 {
		t.Fatalf("pruned %d, want 2 (ids 3 and 4; the newest stays)", n)
	}
	if got := l.ids(0); !sameIDs(got, 5) || l.trimmed() != 4 {
		t.Errorf("read %v, trimmed %d, want the newest (5) and 4", got, l.trimmed())
	}
	newest, err = l.log.Newest(t.Context(), 10)
	if err != nil || !sameIDs(entryIDs(newest), 5) {
		t.Errorf("newest %v (%v), want 5", entryIDs(newest), err)
	}
	// an earlier edge moves nothing back
	if n := l.prune(begin.Add(-time.Hour)); n != 0 || l.trimmed() != 4 {
		t.Errorf("an earlier edge: pruned %d, trimmed %d, want 0 and 4", n, l.trimmed())
	}
	if rows() != 5 {
		t.Errorf("the table holds %d rows, want all 5: Prune deletes nothing", rows())
	}
	// the next push is above every id, and with it the row that was the newest can go
	l.append("d", 1)
	if got := l.ids(0); !sameIDs(got, 5, 6) {
		t.Errorf("read %v, want 5 6", got)
	}
	if n := l.prune(begin.Add(10 * time.Hour)); n != 1 || l.trimmed() != 5 {
		t.Errorf("pruned %d, trimmed %d, want 1 and 5", n, l.trimmed())
	}
}

// Instances prune at the same time (every instance runs the loop): no removed push is counted
// twice, and the counts of all the prunes add up to the pushes removed. The prunes here all start
// while a relay holds the head row (as it does while it appends), so each has taken its snapshot
// before the relay committed and waits for the row. None of them passes the newest row it could see
// (the relay's row is not in its snapshot, although the counter it then reads counts it); the prune
// after the commit removes that row.
func TestPrunesAtOnceCountEachRemovedPushOnce(t *testing.T) {
	t.Parallel()
	l := newPGLog(t)
	ctx := t.Context()
	l.append("a", 40)
	l.clock.Advance(time.Hour)
	relay, err := l.db.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = relay.Rollback(context.WithoutCancel(ctx)) }()
	if err := l.log.Append(ctx, relay, outboxRows("b", 1), l.clock.Now()); err != nil {
		t.Fatal(err)
	}
	const prunes = 6
	if prunes+2 > pgLogConns { // the relay, the prunes and waitingOnALock hold a connection each
		t.Fatalf("%d prunes need a pool of %d connections, have %d", prunes, prunes+2, pgLogConns)
	}
	edge := begin.Add(time.Minute) // the 40 rows of 12:00 are older, the relay's row is not
	var wg sync.WaitGroup
	var mu sync.Mutex
	var total int64
	for range prunes {
		wg.Go(func() {
			n, err := l.log.Prune(ctx, edge)
			if err != nil {
				t.Error(err)
			}
			mu.Lock()
			total += n
			mu.Unlock()
		})
	}
	waitFor(t, "every prune to wait for the relay", func() bool { return l.waitingOnALock() == prunes })
	if err := relay.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	if total != l.trimmed() {
		t.Errorf("the prunes report %d in all, but the edge moved to %d: a push was counted twice or not at all", total, l.trimmed())
	}
	if got := l.trimmed(); got != 39 || !sameIDs(l.ids(0), 40, 41) {
		t.Errorf("trimmed %d, read %v, want 39 and 40 41: the newest row a prune could see stays", got, l.ids(0))
	}
	total += l.prune(edge)
	if total != 40 || l.trimmed() != 40 || !sameIDs(l.ids(0), 41) {
		t.Errorf("with one more prune: %d in all, trimmed %d, read %v, want 40, 40 and 41", total, l.trimmed(), l.ids(0))
	}
}

// Stamps out of id order (two relay instances whose clocks differ). Inside the day the edge falls
// in, the rows above the edge are removed in id order up to the first one that is not old yet: a
// row with a young stamp and a low id stops the run, and the older rows above it stay readable
// until it has aged. The rows of earlier days are removed whole, whatever their ids, because a
// partition drop takes them whole: a young row below them goes with them, and its reader gets a
// reset, never a gap.
func TestPruneStopsAtAYoungRowAmongOldOnesAndRemovesEarlierDaysWhole(t *testing.T) {
	t.Parallel()
	at := func(day, hour int) time.Time { return time.Date(2026, 11, day, hour, 0, 0, 0, time.UTC) }
	t.Run("inside the edge's day", func(t *testing.T) {
		t.Parallel()
		l := newPGLog(t)     // the clock is at the 8th, 12:00
		l.append("day8.", 2) // ids 1, 2 on the 8th
		for _, row := range []struct {
			note string
			at   time.Time
		}{
			{"old", at(9, 1)},     // id 3
			{"young", at(9, 10)},  // id 4: a relay whose clock is ahead
			{"old", at(9, 2)},     // id 5
			{"old", at(9, 2)},     // id 6
			{"newest", at(9, 11)}, // id 7
		} {
			l.clock.Set(row.at)
			l.append(row.note, 1)
		}
		// the edge at 06:00 on the 9th: the 8th goes whole, then id 3; id 4 is young and stops the run
		if n := l.prune(at(9, 6)); n != 3 || l.trimmed() != 3 {
			t.Fatalf("pruned %d, trimmed %d, want 3 and 3", n, l.trimmed())
		}
		if got := l.ids(0); !sameIDs(got, 4, 5, 6, 7) {
			t.Errorf("read %v, want 4 5 6 7: the old rows above the young one stay readable", got)
		}
		if n := l.prune(at(9, 6)); n != 0 {
			t.Errorf("the same edge again pruned %d", n)
		}
		// once id 4 has aged, the run goes on to the newest row, which stays
		if n := l.prune(at(9, 10).Add(time.Minute)); n != 3 || l.trimmed() != 6 || !sameIDs(l.ids(0), 7) {
			t.Errorf("pruned %d, trimmed %d, read %v, want 3, 6 and 7", n, l.trimmed(), l.ids(0))
		}
	})
	t.Run("across midnight", func(t *testing.T) {
		t.Parallel()
		l := newPGLog(t)
		l.clock.Set(at(9, 5))
		l.append("young", 1) // id 1, stamped on the 9th by a relay whose clock is ahead
		l.clock.Set(at(8, 23))
		l.append("day8.", 2) // ids 2, 3 on the 8th
		l.clock.Set(at(9, 8))
		l.append("newest", 1) // id 4
		// the edge at 01:00 on the 9th: the 8th goes whole (ids 2, 3), and id 1 below it with it
		if n := l.prune(at(9, 1)); n != 3 || l.trimmed() != 3 || !sameIDs(l.ids(0), 4) {
			t.Errorf("pruned %d, trimmed %d, read %v, want 3, 3 and 4", n, l.trimmed(), l.ids(0))
		}
	})
}

// The partition manager drops every partition that holds a row (the log was idle for days). The
// table is empty, yet the ids go on: Latest is still the last id, Trimmed says everything up to it
// is gone, and the next push gets the next id.
func TestIDsDoNotRestartAfterEveryPartitionIsDropped(t *testing.T) {
	t.Parallel()
	l := newPGLog(t)
	l.append("a", 3)
	if l.prune(l.clock.Now().Add(-24*time.Hour)) != 0 || l.trimmed() != 0 {
		t.Fatalf("trimmed %d before anything is old", l.trimmed())
	}
	l.clock.Advance(3 * 24 * time.Hour) // 2026-11-11 12:00: the days 8 and 9 ended more than 24 hours ago
	if err := l.parts.Pass(t.Context()); err != nil {
		t.Fatal(err)
	}
	names := l.partitionNames()
	if slices.Contains(names, "fw_push_log_p20261108") || slices.Contains(names, "fw_push_log_p20261109") ||
		!slices.Contains(names, "fw_push_log_p20261110") || !slices.Contains(names, "fw_push_log_p20261114") {
		t.Fatalf("partitions %v, want the 8th and 9th dropped and the 10th to the 14th there", names)
	}
	if n := l.int(`SELECT count(*) FROM fw_push_log`); n != 0 {
		t.Fatalf("the table holds %d rows, want none", n)
	}
	if l.latest() != 3 {
		t.Errorf("latest %d, want 3: the last id stays when its row is gone", l.latest())
	}
	if l.trimmed() != 3 {
		t.Errorf("trimmed %d, want 3: with no row left everything up to the last id is gone", l.trimmed())
	}
	newest, err := l.log.Newest(t.Context(), 10)
	if err != nil || len(newest) != 0 || len(l.ids(0)) != 0 {
		t.Errorf("an empty log read %v and %v (%v)", entryIDs(newest), l.ids(0), err)
	}
	// the retention loop on the empty table moves nothing and fails nothing
	if n := l.prune(l.clock.Now().Add(-24 * time.Hour)); n != 0 {
		t.Errorf("pruned %d on an empty table", n)
	}
	l.append("b", 2)
	if got := l.ids(0); !sameIDs(got, 4, 5) {
		t.Errorf("after the drop the next ids are %v, want 4 5", got)
	}
	if l.latest() != 5 || l.trimmed() != 3 {
		t.Errorf("latest %d, trimmed %d, want 5 and 3", l.latest(), l.trimmed())
	}
}

// A partition is dropped while later ones hold rows: Trimmed is the id below the oldest row left,
// whatever the edge says, so a reader after an id in the dropped partition gets its reset.
func TestTrimmedFollowsADroppedPartitionWhenTheEdgeIsBehind(t *testing.T) {
	t.Parallel()
	l := newPGLog(t)
	l.append("a", 3)                    // the 8th
	l.clock.Advance(2 * 24 * time.Hour) // the 10th, 12:00
	if _, err := l.parts.Ensure(t.Context(), "fw_push_log", l.clock.Now(), l.clock.Now()); err != nil {
		t.Fatal(err)
	}
	l.append("b", 2)
	l.clock.Advance(12 * time.Hour) // the 11th, 00:00: the 8th ended 48 hours ago, the 9th 24
	if err := l.parts.Pass(t.Context()); err != nil {
		t.Fatal(err)
	}
	if slices.Contains(l.partitionNames(), "fw_push_log_p20261108") {
		t.Fatalf("the partition of the 8th was not dropped: %v", l.partitionNames())
	}
	if l.int(`SELECT trimmed_id FROM fw_push_log_head`) != 0 {
		t.Fatal("the retention loop did not run in this test: the edge is 0")
	}
	if l.trimmed() != 3 || l.latest() != 5 || !sameIDs(l.ids(0), 4, 5) {
		t.Errorf("trimmed %d, latest %d, read %v, want 3, 5 and 4 5", l.trimmed(), l.latest(), l.ids(0))
	}
}

// The reads are ordered index scans on each partition's primary key: no sort, no other index and
// no scan of a whole partition.
func TestReadsUseThePrimaryKeyOfEachPartition(t *testing.T) {
	t.Parallel()
	l := newPGLog(t)
	l.append("a", 200)
	plan := func(sql string, args ...any) string {
		t.Helper()
		var lines []string
		err := pgx.BeginFunc(t.Context(), l.db.Pool(), func(tx pgx.Tx) error {
			// the table is tiny, so the planner would read it whole: ask what it does when it must not
			if _, err := tx.Exec(t.Context(), "SET LOCAL enable_seqscan = off"); err != nil {
				return err
			}
			if _, err := tx.Exec(t.Context(), "SET LOCAL enable_bitmapscan = off"); err != nil {
				return err
			}
			rows, err := tx.Query(t.Context(), "EXPLAIN (COSTS OFF) "+sql, args...)
			if err != nil {
				return err
			}
			lines, err = pgx.CollectRows(rows, pgx.RowTo[string])
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(lines, "\n")
	}
	for name, p := range map[string]string{
		"ReadAfter": plan(readAfterSQL, int64(10), 100),
		"Newest":    plan(newestSQL, 100),
	} {
		for _, part := range l.partitionNames() {
			if !strings.Contains(p, "using "+part+"_pkey on "+part) {
				t.Errorf("%s does not read %s by its primary key:\n%s", name, part, p)
			}
		}
		if strings.Contains(p, "Seq Scan on fw_push_log_p") || !strings.Contains(p, "Merge Append") {
			t.Errorf("%s:\n%s", name, p)
		}
	}
	// ReadAfter needs no sort at all; Newest sorts only the rows it returns
	if p := plan(readAfterSQL, int64(10), 100); strings.Contains(p, "Sort\n") || strings.Contains(p, "Sort (") {
		t.Errorf("ReadAfter sorts:\n%s", p)
	}
}

// Start-up refuses the postgres driver when the log's table is not registered with the partition
// manager, and says what to add. (The redis and platform drivers start without it: every test of
// those drivers builds no partition manager.)
func TestStartupRefusesThePostgresDriverWithoutTheRegisteredTable(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]nodeConfig{
		"no partition manager given":            {unregistered: true},
		"a partition manager without the table": {registeredElsewhere: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			_, err := tryNode(t, fwtest.NewDatabase(t).URL, c)
			se, ok := errors.AsType[*fw.StartupError](err)
			if !ok {
				t.Fatalf("start: %v, want a start-up error", err)
			}
			var found *fw.Problem
			for i, p := range se.Problems {
				if p.Module == ModuleID && p.Key == "fw_push_log" {
					found = &se.Problems[i]
				}
			}
			if found == nil {
				t.Fatalf("no problem keyed fw_push_log: %v", err)
			}
			for _, want := range []string{"partitions.WithTable(push.LogTable())", "partitions.Build", "push.LogPartitions(parts)", "before this module"} {
				if !strings.Contains(found.Message, want) {
					t.Errorf("the problem does not name %q: %s", want, found.Message)
				}
			}
		})
	}
}

// Pushes logged on both sides of midnight are in different partitions and are read in id order.
func TestPushesAcrossMidnightAreReadInOrder(t *testing.T) {
	t.Parallel()
	clock := fwtest.NewClock(time.Date(2026, 11, 8, 23, 59, 59, 0, time.UTC))
	n := startNode(t, fwtest.NewDatabase(t).URL, nodeConfig{clock: clock})
	c := orderStream(t, n, "")
	n.publish(acme, "test:order:1", "order.updated", map[string]any{"n": 1})
	first := pushID(t, c.next())
	clock.Advance(2 * time.Second)
	n.publish(acme, "test:order:1", "order.updated", map[string]any{"n": 2})
	second := pushID(t, c.next())
	if first != 1 || second != 2 {
		t.Fatalf("ids %d and %d, want 1 and 2", first, second)
	}
	var days int
	if err := n.db.Pool().QueryRow(t.Context(), `SELECT count(DISTINCT tableoid) FROM fw_push_log`).Scan(&days); err != nil {
		t.Fatal(err)
	}
	if days != 2 {
		t.Errorf("the two pushes are in %d partitions, want 2", days)
	}
	resumed := orderStream(t, n, "0")
	if got := resumed.ids(2); !sameIDs(got, 1, 2) {
		t.Errorf("replayed %v, want 1 2", got)
	}
}

// versionOne is the module's migration set as it was before V0002.
func versionOne(t *testing.T) fs.FS {
	t.Helper()
	const name = "V0001__create_push_tables.sql"
	content, err := fs.ReadFile(Migrations(), name)
	if err != nil {
		t.Fatal(err)
	}
	return fstest.MapFS{name: &fstest.MapFile{Data: content}}
}

// The migration on a database that holds V0001's rows: the ids go on from the old table's highest,
// the old rows are gone and reported as trimmed, an insert of the previous version's relay
// (max(id) + 1 on the emptied table) is refused by the check, and once the table holds rows again
// the counter catches up with a row the previous version wrote. A client that resumes from an old
// id gets a reset; one that had the newest push does not.
func TestMigrationFromTheUnpartitionedLogKeepsTheIDsGoing(t *testing.T) {
	t.Parallel()
	url := fwtest.NewDatabase(t).URL
	db, err := database.Open(t.Context(), "main", url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	ctx := t.Context()
	exec := func(sql string, args ...any) error {
		_, err := db.Pool().Exec(ctx, sql, args...)
		return err
	}
	must := func(sql string, args ...any) {
		t.Helper()
		if err := exec(sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	// back to a database of the previous version: only V0001
	must(`DROP TABLE fw_push_log, fw_push_log_head, fw_push_outbox`)
	must(`DELETE FROM fw_schema_history WHERE module = $1`, ModuleID)
	quiet := slog.New(slog.DiscardHandler)
	if err := database.ApplyMigrations(ctx, db, []fw.MigrationSet{{Module: ModuleID, Files: versionOne(t)}}, quiet); err != nil {
		t.Fatal(err)
	}
	// the previous version's append
	const oldAppend = `INSERT INTO fw_push_log (id, topic, type, client, data, logged_at)
SELECT coalesce(max(id), 0) + 1, 'test:order:1', 'order.updated', 'acme', '{"old":true}', $1 FROM fw_push_log`
	for range 7 {
		must(oldAppend, begin)
	}
	must(`DELETE FROM fw_push_log WHERE id <= 4`) // the previous version's retention

	if err := database.ApplyMigrations(ctx, db, []fw.MigrationSet{{Module: ModuleID, Files: Migrations()}}, quiet); err != nil {
		t.Fatalf("V0002: %v", err)
	}
	clock := fwtest.NewClock(begin)
	logParts(t, url, clock)
	l := &pgLog{t: t, db: db, log: NewPostgresLog(db), clock: clock}
	if got := l.int(`SELECT last_id FROM fw_push_log_head`); got != 7 {
		t.Fatalf("last_id %d, want 7 carried over", got)
	}
	if l.int(`SELECT count(*) FROM fw_push_log`) != 0 || l.int(`SELECT count(*) FROM fw_push_log_head`) != 1 {
		t.Fatal("want an empty log and one head row")
	}
	if l.latest() != 7 || l.trimmed() != 7 || len(l.ids(0)) != 0 {
		t.Errorf("latest %d, trimmed %d, read %v, want 7, 7 and nothing", l.latest(), l.trimmed(), l.ids(0))
	}
	var def string
	if err := db.Pool().QueryRow(ctx, `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'fw_push_log_id_after_migration' AND conrelid = 'fw_push_log'::regclass`).Scan(&def); err != nil {
		t.Fatal(err)
	}
	if def != "CHECK ((id > 7))" {
		t.Errorf("check %q, want CHECK ((id > 7))", def)
	}
	// a relay of the previous version computes id 1 on the emptied table: refused, by the check
	err = exec(oldAppend, begin)
	pgErr, ok := errors.AsType[*pgconn.PgError](err)
	if !ok || pgErr.Code != "23514" || pgErr.ConstraintName != "fw_push_log_id_after_migration" {
		t.Fatalf("the previous version's insert: %v, want the check fw_push_log_id_after_migration to refuse it", err)
	}
	// a head row cannot be added or doubled
	if err := exec(`INSERT INTO fw_push_log_head (last_id) VALUES (0)`); err == nil {
		t.Error("a second head row was inserted")
	}

	// a client that resumes from an id of the old table is told to reset; one that had the newest
	// push is not, and both get the next push under the next id
	n := startNode(t, url, nodeConfig{})
	behind, upToDate := orderStream(t, n, "5"), orderStream(t, n, "7")
	if f, want := behind.next(), "id: 7\nevent: reset\ndata: {\"reason\":\"retention\",\"latest\":7}\n\n"; f != want {
		t.Errorf("resuming from 5: %q, want %q", f, want)
	}
	n.publish(acme, "test:order:1", "order.updated", map[string]any{"new": true})
	for name, c := range map[string]*client{"behind": behind, "up to date": upToDate} {
		if id := pushID(t, c.next()); id != 8 {
			t.Errorf("%s: the first push after the upgrade has id %d, want 8", name, id)
		}
	}
	if l.trimmed() != 7 {
		t.Errorf("trimmed %d, want 7", l.trimmed())
	}
	// with rows in the table the previous version's insert passes the check (9 > 7) without moving
	// the counter; the next append continues above it
	must(oldAppend, begin)
	if l.int(`SELECT last_id FROM fw_push_log_head`) != 8 || l.int(`SELECT max(id) FROM fw_push_log`) != 9 {
		t.Fatal("want the previous version's row at 9 and the counter still at 8")
	}
	l.append("next", 2)
	if got := l.ids(7); !sameIDs(got, 8, 9, 10, 11) || l.latest() != 11 {
		t.Errorf("ids %v, latest %d, want 8 to 11 and 11", got, l.latest())
	}
}
