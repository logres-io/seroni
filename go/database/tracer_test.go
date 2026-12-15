package database_test

import (
	"bytes"
	"context"
	"errors"
	"maps"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/trace"
)

// Every statement is timed and, with tracing.database, a CLIENT span (tracing contract sections
// 6.4 and 10).

type spanSink struct {
	mu    sync.Mutex
	spans []trace.SpanData
}

func (s *spanSink) Export(_ context.Context, spans []trace.SpanData) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.spans = append(s.spans, spans...)
	return nil
}

func (*spanSink) Shutdown(context.Context) error { return nil }

func (s *spanSink) named(name string) (trace.SpanData, map[string]string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sp := range s.spans {
		if sp.Name == name {
			attrs := map[string]string{}
			for _, a := range sp.Attrs {
				attrs[a.Key] = a.Str()
			}
			return sp, attrs, true
		}
	}
	return trace.SpanData{}, nil, false
}

// tracedDB starts an application with one database instance and an exporter the test reads.
func tracedDB(t *testing.T, extra map[string]string) (*fw.Running, *database.DB, *spanSink) {
	t.Helper()
	url := fwtest.NewDatabase(t).URL
	env := map[string]string{
		"APP_ENV":                          "test",
		"DATABASE_INSTANCES_MAIN_URL":      "jdbc:" + strings.Replace(url, "postgres://postgres:postgres@", "postgresql://", 1),
		"DATABASE_INSTANCES_MAIN_USERNAME": "postgres",
		"DATABASE_INSTANCES_MAIN_PASSWORD": "postgres",
		"TRACING_SAMPLE_RATIO":             "1",
	}
	maps.Copy(env, extra)
	sink := &spanSink{}
	app := fw.New("db-demo", fw.WithEnvironment(env), fw.WithConfigDir(configDir(t)), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}),
		fw.WithTraceExporter(sink))
	declared := database.Declare(app)
	var main *database.DB
	r, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, declared)
		if err != nil {
			return nil, err
		}
		db, ok := dbs.Default()
		if !ok {
			return nil, errors.New("no default instance")
		}
		main = db
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Shutdown() })
	if main == nil {
		t.Fatal("build did not run")
		return nil, &database.DB{}, sink
	}
	return r, main, sink
}

func series(b *fw.Boot, family string, labels ...string) (value float64, count uint64, found bool) {
	for _, f := range b.Metrics().Snapshot().Families {
		if f.Name != family {
			continue
		}
		for _, s := range f.Samples {
			if strings.Join(s.LabelValues, ",") == strings.Join(labels, ",") {
				return s.Value, s.Count, true
			}
		}
	}
	return 0, 0, false
}

func TestAStatementIsASpanWithItsTextAndNeverItsValues(t *testing.T) {
	t.Parallel()
	r, db, sink := tracedDB(t, nil)
	b := r.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /things")
	var got string
	const named = "-- name: EchoSecret :one\nSELECT $1::text"
	if err := db.Pool().QueryRow(ctx, named, "hunter2-bound-value").Scan(&got); err != nil || got != "hunter2-bound-value" {
		t.Fatalf("query: %q %v", got, err)
	}
	if _, err := db.Pool().Exec(ctx, "SELECT $1::int", 42); err != nil {
		t.Fatal(err)
	}
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	s, attrs, ok := sink.named("db EchoSecret")
	if !ok {
		t.Fatalf("no span for the named query among %+v", sink.spans)
	}
	if s.Kind != trace.Client || s.Status != trace.Unset || s.Parent != root.Context().SpanID || s.TraceID != root.Context().TraceID {
		t.Errorf("span %+v", s)
	}
	if attrs[trace.AttrQueryText] != named || attrs["db.system.name"] != "postgresql" || attrs["fw.db.instance"] != "main" || attrs["db.namespace"] == "" {
		t.Errorf("attributes %v", attrs)
	}
	if _, _, ok := sink.named("db SELECT"); !ok {
		t.Error("no span for the statement without a name")
	}
	for _, sp := range sink.spans {
		for _, a := range sp.Attrs {
			if strings.Contains(a.Str(), "hunter2") || a.Str() == "42" {
				t.Errorf("span %s carries a bound value in %s", sp.Name, a.Key)
			}
		}
	}
	if _, count, ok := series(b, "fw_db_query_duration_seconds", "main", "EchoSecret"); !ok || count != 1 {
		t.Errorf("fw_db_query_duration_seconds{main,EchoSecret}: found %v, %d observations", ok, count)
	}
	if v, _, ok := series(b, "fw_db_pool_connections", "main", "max"); !ok || v < 1 {
		t.Errorf("fw_db_pool_connections{main,max} is %v (found %v)", v, ok)
	}
	if _, count, ok := series(b, "fw_db_pool_wait_duration_seconds", "main"); !ok || count == 0 {
		t.Errorf("fw_db_pool_wait_duration_seconds{main}: found %v, %d observations", ok, count)
	}
}

func TestABatchAndACopyAreEachOneSpanAndOneTimingAndNeverTheirValues(t *testing.T) {
	t.Parallel()
	r, db, sink := tracedDB(t, nil)
	b := r.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "POST /things")
	const insert = "-- name: EchoBatch :exec\nSELECT $1::text"
	batch := &pgx.Batch{}
	batch.Queue(insert, "hunter2-batch-value")
	batch.Queue(insert, "hunter2-other-value")
	batch.Queue(insert, "hunter2-third-value")
	if err := db.Pool().SendBatch(ctx, batch).Close(); err != nil {
		t.Fatal(err)
	}
	// statements that differ: named OTHER, each text once
	mixed := &pgx.Batch{}
	mixed.Queue("SELECT $1::int", 4242)
	mixed.Queue("SELECT $1::int", 4343)
	mixed.Queue("-- name: EchoBatch :exec\nSELECT $1::text", "hunter2-mixed-value")
	if err := db.Pool().SendBatch(ctx, mixed).Close(); err != nil {
		t.Fatal(err)
	}
	// an empty batch is nothing
	if err := db.Pool().SendBatch(ctx, &pgx.Batch{}).Close(); err != nil {
		t.Fatal(err)
	}
	// a batch whose statement fails
	bad := &pgx.Batch{}
	bad.Queue("DELETE FROM no_such_table_for_the_batch WHERE name = $1", "hunter2-failing-value")
	bad.Queue("DELETE FROM no_such_table_for_the_batch WHERE name = $1", "hunter2-failing-too")
	if err := db.Pool().SendBatch(ctx, bad).Close(); err == nil {
		t.Fatal("the batch with an unknown table succeeded")
	}
	// a copy, inside one transaction so that the temporary table is on its connection
	tx, err := db.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "CREATE TEMP TABLE copied_things (id int, name text) ON COMMIT DROP"); err != nil {
		t.Fatal(err)
	}
	rows := [][]any{{1, "hunter2-copied-value"}, {2, "hunter2-copied-too"}}
	if n, err := tx.CopyFrom(ctx, pgx.Identifier{"copied_things"}, []string{"id", "name"}, pgx.CopyFromRows(rows)); err != nil || n != 2 {
		t.Fatalf("copy: %d %v", n, err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}

	var batches, others, failed, copies []trace.SpanData
	for _, sp := range sink.spans {
		for _, a := range sp.Attrs {
			if strings.Contains(a.Str(), "hunter2") || a.Str() == "4242" || a.Str() == "4343" {
				t.Errorf("span %s carries a bound value in %s", sp.Name, a.Key)
			}
		}
		size := int64(-1)
		for _, a := range sp.Attrs {
			if a.Key == database.AttrBatchSize {
				size = a.Int64()
			}
		}
		switch {
		case sp.Name == "db EchoBatch" && size == 3:
			batches = append(batches, sp)
		case sp.Name == "db OTHER" && size == 3:
			others = append(others, sp)
		case sp.Name == "db DELETE" && size == 2:
			failed = append(failed, sp)
		case sp.Name == "db COPY":
			copies = append(copies, sp)
		case size >= 0:
			t.Errorf("an unexpected batch span %s of %d", sp.Name, size)
		}
	}
	if len(batches) != 1 || len(others) != 1 || len(failed) != 1 || len(copies) != 1 {
		t.Fatalf("batch %d, mixed %d, failed %d, copy %d spans among %+v", len(batches), len(others), len(failed), len(copies), sink.spans)
	}
	text := func(sp trace.SpanData) string {
		for _, a := range sp.Attrs {
			if a.Key == trace.AttrQueryText {
				return a.Str()
			}
		}
		return ""
	}
	if s := batches[0]; s.Kind != trace.Client || s.Status != trace.Unset || s.Parent != root.Context().SpanID || text(s) != insert {
		t.Errorf("the batch span: %+v %q", s, text(s))
	}
	if got, want := text(others[0]), "SELECT $1::int; "+insert; got != want {
		t.Errorf("the mixed batch's text %q, want %q", got, want)
	}
	if s := failed[0]; s.Status != trace.Error || s.Message != "SQLSTATE 42P01" {
		t.Errorf("the failed batch: %v %q", s.Status, s.Message)
	}
	if got, want := text(copies[0]), `COPY "copied_things" ("id", "name") FROM STDIN`; got != want {
		t.Errorf("the copy's text %q, want %q", got, want)
	}
	for _, want := range []struct {
		query string
		count uint64
	}{{"EchoBatch", 1}, {"OTHER", 1}, {"DELETE", 1}, {"COPY", 1}} {
		if _, count, ok := series(b, "fw_db_query_duration_seconds", "main", want.query); !ok || count != want.count {
			t.Errorf("fw_db_query_duration_seconds{main,%s}: found %v, %d observations, want %d", want.query, ok, count, want.count)
		}
	}
	if v, _, ok := series(b, "fw_db_query_errors_total", "main", "DELETE"); !ok || v != 1 {
		t.Errorf("fw_db_query_errors_total{main,DELETE} is %v (found %v), want 1 for the failed batch", v, ok)
	}
}

func TestAFailedStatementSaysItsSQLStateAndNotTheServersMessage(t *testing.T) {
	t.Parallel()
	r, db, sink := tracedDB(t, map[string]string{"TRACING_SAMPLE_RATIO": "0"})
	b := r.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /things")
	_, err := db.Pool().Exec(ctx, "-- name: BadCast :exec\nSELECT $1::uuid", "not-a-uuid-secret")
	if err == nil {
		t.Fatal("the cast did not fail")
	}
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	s, attrs, ok := sink.named("db BadCast")
	if !ok {
		t.Fatal("the failed statement's part was not kept")
	}
	if s.Status != trace.Error || s.Message != "SQLSTATE 22P02" || attrs["db.response.status_code"] != "22P02" || attrs[trace.AttrErrorType] != "*pgconn.PgError" {
		t.Errorf("message %q, attributes %v", s.Message, attrs)
	}
	if strings.Contains(s.Message, "not-a-uuid") {
		t.Error("the span repeats the bound value from the server's message")
	}
	if v, _, _ := series(b, "fw_db_query_errors_total", "main", "BadCast"); v != 1 {
		t.Errorf("fw_db_query_errors_total{main,BadCast} is %v", v)
	}
}

func TestAConstraintViolationIsAnOutcomeNotAnError(t *testing.T) {
	t.Parallel()
	r, db, sink := tracedDB(t, nil)
	b := r.Boot()
	if _, err := db.Pool().Exec(t.Context(), "CREATE TABLE once (id text PRIMARY KEY)"); err != nil {
		t.Fatal(err)
	}
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "POST /once")
	const insert = "-- name: InsertOnce :exec\nINSERT INTO once (id) VALUES ($1)"
	_, _ = db.Pool().Exec(ctx, insert, "a")
	if _, err := db.Pool().Exec(ctx, insert, "a"); err == nil {
		t.Fatal("the second insert did not fail")
	}
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	states := []string{}
	for _, sp := range sink.spans {
		if sp.Name != "db InsertOnce" {
			continue
		}
		if sp.Status != trace.Unset {
			t.Errorf("the insert's span is an error: %q", sp.Message)
		}
		for _, a := range sp.Attrs {
			if a.Key == "db.response.status_code" {
				states = append(states, a.Str())
			}
		}
	}
	if len(states) != 1 || states[0] != "23505" {
		t.Errorf("SQLSTATEs %v: want the violation recorded as an attribute", states)
	}
	if v, _, _ := series(b, "fw_db_query_errors_total", "main", "InsertOnce"); v != 0 {
		t.Errorf("fw_db_query_errors_total counted a constraint violation: %v", v)
	}
}

func TestStatementSpansCanBeTurnedOffAndTheTimingsStay(t *testing.T) {
	t.Parallel()
	r, db, sink := tracedDB(t, map[string]string{"TRACING_DATABASE": "false"})
	b := r.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /things")
	if _, err := db.Pool().Exec(ctx, "-- name: Quiet :exec\nSELECT 1"); err != nil {
		t.Fatal(err)
	}
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := sink.named("db Quiet"); ok {
		t.Error("a statement span with tracing.database false")
	}
	if _, _, ok := sink.named("GET /things"); !ok {
		t.Error("the root was not exported")
	}
	if _, count, ok := series(b, "fw_db_query_duration_seconds", "main", "Quiet"); !ok || count != 1 {
		t.Errorf("the timing is missing: found %v, %d observations", ok, count)
	}
}
