package metering_test

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/usecase"
)

// Refused USAGE rows (contract section 4, owner ruling 2026-12-04): the platform driver reads its
// own outbox for the rows the platform's outbox processor kept as refused, counts each once in
// fw_usage_refused_total{meter,code} and logs one ERROR line for it, without changing what the
// platform wrote.

// recordUsage runs a use case that records quantity on meter with a reference, and returns the
// USAGE row's id.
func recordUsage(t *testing.T, e *env, meter metering.Meter, id string) string {
	t.Helper()
	d := e.define(t, func(_ context.Context, cx fw.Context, id string) (*usecase.Plan[shipmentEvent], error) {
		rec, err := e.meters.Record(cx, meter, 3, metering.Reference("ref-"+id))
		if err != nil {
			return nil, err
		}
		return usecase.NewPlan(e.dispatched(cx, id), rec), nil
	})
	if _, err := d.Run(t.Context(), e.cx, id); err != nil {
		t.Fatal(err)
	}
	var rowID string
	if err := e.db.Pool().QueryRow(t.Context(),
		`SELECT id FROM outbox_messages WHERE type = 'USAGE' AND payload LIKE '%"reference":"ref-' || $1 || '"%'`, id).Scan(&rowID); err != nil {
		t.Fatal(err)
	}
	return rowID
}

// refuse marks a row as the platform's outbox processor marks a terminal refusal (its MarkFailed
// with the processor's BlockingMarker before the platform's text).
func refuse(t *testing.T, db *database.DB, id string, status int, message string) {
	t.Helper()
	if _, err := db.Pool().Exec(t.Context(), `UPDATE outbox_messages
   SET status = $2, error_message = $3, retry_count = LEAST(retry_count + 1, 32767), updated_at = $4
 WHERE id = $1`, id, status, message, testNow.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
}

type rowState struct {
	status, retries int
	message         string
	updated         time.Time
	headers         map[string]any
}

func stateOf(t *testing.T, db *database.DB, id string) rowState {
	t.Helper()
	var s rowState
	if err := db.Pool().QueryRow(t.Context(),
		`SELECT status, retry_count, COALESCE(error_message, ''), updated_at, COALESCE(headers, '{}'::jsonb) FROM outbox_messages WHERE id = $1`, id).
		Scan(&s.status, &s.retries, &s.message, &s.updated, &s.headers); err != nil {
		t.Fatal(err)
	}
	return s
}

func pass(t *testing.T, e *env) int {
	t.Helper()
	n, err := e.meters.RefusalsPass(t.Context(), e.db)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestARefusedRowIsCountedAndLoggedOnceAndTheRowIsLeftAsThePlatformWroteIt(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	notFound := recordUsage(t, e, dispatched, "shp_1")
	forbidden := recordUsage(t, e, rendered, "shp_2")
	pending := recordUsage(t, e, dispatched, "shp_3")
	if _, err := e.db.Pool().Exec(t.Context(), `UPDATE outbox_messages SET headers = '{"traceparent":"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"}' WHERE id = $1`, notFound); err != nil {
		t.Fatal(err)
	}
	refuse(t, e.db, notFound, 2, "[blocking] METER_NOT_FOUND: no meter orders:fulfilment:shipment:dispatched")
	refuse(t, e.db, forbidden, 5, "[blocking] CLIENT_FORBIDDEN: the application does not serve the client acme")
	before := stateOf(t, e.db, notFound)

	if n := pass(t, e); n != 2 {
		t.Fatalf("first pass counted %d rows, want 2", n)
	}
	if n := pass(t, e); n != 0 {
		t.Fatalf("second pass counted %d rows, want 0", n)
	}

	if n := e.counter("fw_usage_refused_total", dispatched.Code(), "METER_NOT_FOUND"); n != 1 {
		t.Errorf("fw_usage_refused_total{dispatched,METER_NOT_FOUND} = %v, want 1", n)
	}
	if n := e.counter("fw_usage_refused_total", rendered.Code(), "CLIENT_FORBIDDEN"); n != 1 {
		t.Errorf("fw_usage_refused_total{rendered,CLIENT_FORBIDDEN} = %v, want 1", n)
	}
	logs := e.logs.String()
	for _, want := range []string{
		`level=ERROR msg="usage refused by the platform: the row is kept and not retried; this is a bug in the application" module=metering id=` + notFound +
			` meter=orders:fulfilment:shipment:dispatched code=METER_NOT_FOUND status=BAD_REQUEST client=acme`,
		`id=` + forbidden + ` meter=orders:documents:document:pages-rendered code=CLIENT_FORBIDDEN status=FORBIDDEN client=acme`,
	} {
		if strings.Count(logs, want) != 1 {
			t.Errorf("want once %q in\n%s", want, logs)
		}
	}
	if strings.Count(logs, "usage refused by the platform") != 2 {
		t.Errorf("want two refusal lines:\n%s", logs)
	}
	for _, never := range []string{"ref-shp_", "no meter", "does not serve", pending} {
		if strings.Contains(logs, never) {
			t.Errorf("the log carries %q:\n%s", never, logs)
		}
	}

	after := stateOf(t, e.db, notFound)
	if after.status != before.status || after.retries != before.retries || after.message != before.message || !after.updated.Equal(before.updated) {
		t.Errorf("the platform's columns changed: before %+v after %+v", before, after)
	}
	if after.headers["traceparent"] != before.headers["traceparent"] || after.headers[metering.RefusalCountedKey] == nil {
		t.Errorf("headers %v: want the trace context kept and %s added", after.headers, metering.RefusalCountedKey)
	}
	if got := stateOf(t, e.db, pending); got.status != 0 || len(got.headers) != 0 {
		t.Errorf("a pending row was touched: %+v", got)
	}
}

// A row the processor will retry, or one already counted, is not counted; nor is a USAGE row of
// another status or a row of another type in a refused status.
func TestOnlyUncountedRefusedUsageRowsAreCounted(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	gateway := recordUsage(t, e, dispatched, "shp_1")
	refuse(t, e.db, gateway, 6, "GATEWAY_ERROR: 502") // retryable: the processor puts it back to 0
	counted := recordUsage(t, e, dispatched, "shp_2")
	refuse(t, e.db, counted, 2, "[blocking] INVALID_ITEM: quantity")
	if _, err := e.db.Pool().Exec(t.Context(),
		`UPDATE outbox_messages SET headers = jsonb_build_object($2::text, 'earlier') WHERE id = $1`, counted, metering.RefusalCountedKey); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.Pool().Exec(t.Context(), `INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id)
VALUES ('evt1', 'EVENT', '{}', 2, '[blocking] INVALID: x', 'acme')`); err != nil {
		t.Fatal(err)
	}
	if n := pass(t, e); n != 0 {
		t.Fatalf("counted %d rows, want 0", n)
	}
	if strings.Contains(e.logs.String(), "usage refused") {
		t.Fatalf("logged a refusal:\n%s", e.logs.String())
	}
}

// An operator's skip changes the stored message and updated_at, not the mark: a counted row stays
// counted. A row skipped before any pass saw it is counted with the code behind the marker.
func TestASkippedRowIsCountedOnce(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	first := recordUsage(t, e, dispatched, "shp_1")
	refuse(t, e.db, first, 2, "[blocking] METER_NOT_FOUND: no meter")
	if n := pass(t, e); n != 1 {
		t.Fatalf("counted %d, want 1", n)
	}
	skipped := recordUsage(t, e, dispatched, "shp_2")
	refuse(t, e.db, skipped, 2, "[blocking] METER_NOT_FOUND: no meter")
	if _, err := e.db.Pool().Exec(t.Context(), `UPDATE outbox_messages
   SET error_message = '[skipped by operator] ' || substr(error_message, char_length('[blocking] ') + 1), updated_at = $1
 WHERE type = 'USAGE'`, testNow.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if n := pass(t, e); n != 1 {
		t.Fatalf("counted %d after the skip, want 1 (the row not seen before)", n)
	}
	if n := e.counter("fw_usage_refused_total", dispatched.Code(), "METER_NOT_FOUND"); n != 2 {
		t.Fatalf("fw_usage_refused_total = %v, want 2", n)
	}
}

// The meter label stays within the declared meters, and the code label within the codes at the
// start of a stored message.
func TestTheLabelsAreBounded(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	if _, err := e.db.Pool().Exec(t.Context(), `INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id) VALUES
('u1', 'USAGE', '{"meter":"orders:old:thing:counted"}', 2, '[blocking] METER_NOT_FOUND: x', 'acme'),
('u2', 'USAGE', 'not json', 2, '[blocking] marshal: json: cannot', NULL)`); err != nil {
		t.Fatal(err)
	}
	if n := pass(t, e); n != 2 {
		t.Fatalf("counted %d, want 2", n)
	}
	if n := e.counter("fw_usage_refused_total", "undeclared", "METER_NOT_FOUND"); n != 1 {
		t.Errorf("{undeclared,METER_NOT_FOUND} = %v, want 1", n)
	}
	if n := e.counter("fw_usage_refused_total", "undeclared", "UNKNOWN"); n != 1 {
		t.Errorf("{undeclared,UNKNOWN} = %v, want 1", n)
	}
	if !strings.Contains(e.logs.String(), "id=u2 meter=undeclared code=UNKNOWN status=BAD_REQUEST client=\"\"") {
		t.Errorf("log:\n%s", e.logs.String())
	}
}

func TestAPassCountsAtMostRefusalsPerPassOldestFirst(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	total := metering.RefusalsPerPass + 7
	if _, err := e.db.Pool().Exec(t.Context(), `INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id, created_at)
SELECT 'u' || lpad(g::text, 4, '0'), 'USAGE', '{"meter":"orders:fulfilment:shipment:dispatched"}', 2, '[blocking] INVALID_ITEM: x', 'acme',
       $1::timestamptz + g * interval '1 second'
  FROM generate_series(1, $2::int) g`, testNow, total); err != nil {
		t.Fatal(err)
	}
	if n := pass(t, e); n != metering.RefusalsPerPass {
		t.Fatalf("first pass %d, want %d", n, metering.RefusalsPerPass)
	}
	var newest string
	if err := e.db.Pool().QueryRow(t.Context(),
		`SELECT max(id) FROM outbox_messages WHERE headers -> $1 IS NOT NULL`, metering.RefusalCountedKey).Scan(&newest); err != nil {
		t.Fatal(err)
	}
	if want := fmt.Sprintf("u%04d", metering.RefusalsPerPass); newest != want {
		t.Errorf("the newest counted row is %s, want %s (oldest first)", newest, want)
	}
	if n := pass(t, e); n != 7 {
		t.Fatalf("second pass %d, want 7", n)
	}
	if n := e.counter("fw_usage_refused_total", dispatched.Code(), "INVALID_ITEM"); n != float64(total) {
		t.Fatalf("counted %v, want %d", n, total)
	}
}

// Two replicas on one outbox, passing at once, count each row once between them.
func TestReplicasCountEachRowOnce(t *testing.T) {
	t.Parallel()
	a := newEnv(t, envOptions{})
	b := newEnv(t, envOptions{db: a.db})
	const rows = 150
	if _, err := a.db.Pool().Exec(t.Context(), `INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id)
SELECT 'u' || g, 'USAGE', '{"meter":"orders:fulfilment:shipment:dispatched"}', 5, '[blocking] METER_NOT_OWNED: x', 'acme'
  FROM generate_series(1, $1::int) g`, rows); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	counts := make([]int, 8)
	for i := range counts {
		e := a
		if i%2 == 1 {
			e = b
		}
		wg.Go(func() {
			for {
				n, err := e.meters.RefusalsPass(t.Context(), e.db)
				if err != nil {
					t.Error(err)
					return
				}
				if n == 0 {
					return
				}
				counts[i] += n
			}
		})
	}
	wg.Wait()
	sum := 0
	for _, n := range counts {
		sum += n
	}
	both := a.counter("fw_usage_refused_total", dispatched.Code(), "METER_NOT_OWNED") +
		b.counter("fw_usage_refused_total", dispatched.Code(), "METER_NOT_OWNED")
	if sum != rows || both != rows {
		t.Fatalf("counted %d rows (metrics %v) between the replicas, want %d", sum, both, rows)
	}
	lines := strings.Count(a.logs.String(), "usage refused") + strings.Count(b.logs.String(), "usage refused")
	if lines != rows {
		t.Fatalf("%d lines, want %d", lines, rows)
	}
}

// Start-up: the platform driver reads the outbox for refusals, so it needs the database unless the
// interval is 0s; the interval is 0s or 10s to 1h; WithLocks needs a default lock instance.
func TestTheRefusalsLoopsStartUpProblems(t *testing.T) {
	t.Parallel()
	_, err := startEnv(t, envOptions{noDB: true})
	if got := problems(err); len(got) != 1 || !strings.HasPrefix(got[0], "metering.refusals.interval: the platform driver reads the USAGE rows the platform refused") {
		t.Errorf("without the database: %q", got)
	}
	if _, err := startEnv(t, envOptions{noDB: true, env: map[string]string{"METERING_REFUSALS_INTERVAL": "0s"}}); err != nil {
		t.Errorf("interval 0s without the database: %v", err)
	}
	if _, err := startEnv(t, envOptions{env: map[string]string{"METERING_REFUSALS_INTERVAL": "5s"}}); err == nil ||
		!strings.Contains(err.Error(), "must be 0s (off) or from 10s to 1h") {
		t.Errorf("interval 5s: %v", err)
	}
	_, err = startEnv(t, envOptions{locks: []locks.BuildOption{}})
	if got := problems(err); len(got) != 1 || !strings.Contains(got[0], "metering.WithLocks: no lock instance is configured") {
		t.Errorf("WithLocks without a store: %q", got)
	}
	if _, err := startEnv(t, envOptions{locks: []locks.BuildOption{locks.WithStore("main", locks.Memory())}}); err != nil {
		t.Errorf("WithLocks with a store: %v", err)
	}
}

// The loop runs with the platform driver and an interval above zero; never with the log driver,
// whose rows are never refused.
func TestTheRefusalsLoopRunsOnlyWithThePlatformDriver(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name string
		env  map[string]string
		want bool
	}{
		{"platform", nil, true},
		{"platform, 0s", map[string]string{"METERING_REFUSALS_INTERVAL": "0s"}, false},
		{"log", map[string]string{"METERING_DRIVER": "log"}, false},
	} {
		e := newEnv(t, envOptions{env: c.env})
		var names []string
		for _, r := range e.boot.HealthReport(t.Context()).Results {
			names = append(names, r.Name)
		}
		if got := slices.Contains(names, "background:"+metering.RefusalsLoopName); got != c.want {
			t.Errorf("%s: loop %v, want %v (health checks %v)", c.name, got, c.want, names)
		}
	}
}
