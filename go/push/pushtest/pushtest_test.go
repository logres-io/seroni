package pushtest_test

import (
	"log/slog"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/push/pushtest"
	"seroni.logres.io/go/usecase"
)

func TestMain(m *testing.M) { fwtest.Main(m) }

func outboxDB(t *testing.T) *database.DB {
	t.Helper()
	db, err := database.Open(t.Context(), "main", fwtest.NewDatabase(t).URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := database.ApplyMigrations(t.Context(), db, []fw.MigrationSet{{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()}},
		slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestWrittenReturnsThePushRowsInOrderWithTheirPayloadDecoded(t *testing.T) {
	t.Parallel()
	db := outboxDB(t)
	clock := fwtest.NewClock(time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC))
	w := usecase.NewOutboxWriter(fw.NewIds(clock), clock)
	cx := fw.ContextFor(fw.MustClientID("acme"))
	push := func(topic string, opts ...usecase.PushOption) usecase.PlatformPush {
		return usecase.PlatformPush{Context: cx, Step: usecase.Push(topic, "order.updated", map[string]any{"n": 1}, opts...)}
	}
	err := pgx.BeginFunc(t.Context(), db.Pool(), func(tx pgx.Tx) error {
		return w.WritePushes(t.Context(), dbtx.New(tx), push("shop:order:1"), push("shop:board", usecase.PushUngrouped(), usecase.PushID("pid_1")),
			push("shop:order:2", usecase.PushMessageGroup("grp"), usecase.PushClientCode("globex")))
	})
	if err != nil {
		t.Fatal(err)
	}
	got, err := pushtest.Written(t.Context(), db)
	if err != nil || len(got) != 3 {
		t.Fatalf("rows %+v, %v", got, err)
	}
	if r := got[0]; r.MessageGroup != "shop:order:1" || !r.HasMessageGroup || r.ClientID != "acme" || r.Push.Topic != "shop:order:1" ||
		r.Push.Type != "order.updated" || string(r.Push.Data) != `{"n":1}` || r.Push.ClientCode != "acme" || r.Push.PushID != r.ID {
		t.Errorf("first %+v", r)
	}
	if r := got[1]; r.HasMessageGroup || r.ID != "pid_1" || r.Push.PushID != "pid_1" {
		t.Errorf("second %+v", r)
	}
	if r := got[2]; r.MessageGroup != "grp" || r.Push.ClientCode != "globex" || r.ClientID != "acme" {
		t.Errorf("third %+v", r)
	}
}
