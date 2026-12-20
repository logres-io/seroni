package usecasetest_test

import (
	"context"
	"log/slog"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/usecase/usecasetest"
)

func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		return database.ApplyMigrations(ctx, db, []fw.MigrationSet{{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()}},
			slog.New(slog.DiscardHandler))
	}))
}

var orderPlacedType = event.MustType("demo:sales:order:placed")

type orderPlaced struct {
	Meta     event.Metadata `json:"-"`
	OrderID  string         `json:"orderId"`
	Customer string         `json:"customer"`
}

func (e orderPlaced) Metadata() event.Metadata { return e.Meta }

// placeOrder is a small use case that places one order.
type placeOrder struct {
	usecase.NoValidation[string]
	events *event.Factory
}

func (placeOrder) Authorize(context.Context, fw.Context, string) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u placeOrder) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[string], _ database.Conn) (*usecase.Plan[orderPlaced], error) {
	ev := orderPlaced{
		Meta:     u.events.Metadata(cx, orderPlacedType, "ord_1"),
		OrderID:  "ord_1",
		Customer: cmd.Command(),
	}
	return usecase.NewPlan(ev), nil
}

func TestOutboxHelpersDecodeEventsAndAuditLogs(t *testing.T) {
	t.Parallel()
	tdb := fwtest.NewDatabase(t)
	db, err := database.Open(t.Context(), "main", tdb.URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })

	app := fw.New("demo", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithConfigDir(t.TempDir()))
	outbox := usecase.Declare(app)
	var (
		runner *usecase.Runner
		events *event.Factory
	)
	running, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		var rErr error
		runner, rErr = usecase.NewRunner(b, outbox, db)
		events = event.NewFactory(b.Clock(), b.Ids())
		return nil, rErr
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = running.Shutdown() })

	uc, err := usecase.Define(runner, usecase.MustName("place-order"), placeOrder{events: events})
	if err != nil {
		t.Fatal(err)
	}

	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("prn_ann"))
	if _, err := uc.Run(t.Context(), cx, "Ada"); err != nil {
		t.Fatal(err)
	}

	got := usecasetest.AssertEmitted[orderPlaced](t, db, orderPlacedType)
	if got.Data.OrderID != "ord_1" || got.Data.Customer != "Ada" || got.ClientCode != "acme" {
		t.Fatalf("decoded event = %+v", got)
	}
	usecasetest.AssertNoneEmitted(t, db, event.MustType("demo:sales:order:cancelled"))

	audits := usecasetest.AuditLogs(t, db)
	if len(audits) != 1 || audits[0].Operation != "place-order" {
		t.Fatalf("audit logs = %+v", audits)
	}
}
