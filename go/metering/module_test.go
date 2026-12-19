package metering_test

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/metering/meteringtest"
	"seroni.logres.io/go/usecase"
)

// Start-up problems (contract section 8), reported together.

func TestBuildReportsEveryMeterProblemTogether(t *testing.T) {
	t.Parallel()
	_, err := startEnv(t, envOptions{meters: []metering.Meter{
		dispatched,
		metering.NewMeter("orders:fulfilment:shipment", "count", "Three segments", ""),
		metering.NewMeter("billing:usage:invoice:sent", "count", "Another application's", ""),
		metering.NewMeter("orders:fulfilment:shipment:dispatched", "count", "The same code again", ""),
		metering.NewMeter("orders:storage:object:bytes", "Bytes", "", ""),
		{},
	}})
	got := problems(err)
	for _, want := range []string{
		"meter orders:fulfilment:shipment: the code must be {application}:{subdomain}:{aggregate}:{meter}",
		"meter billing:usage:invoice:sent: the code names the application 'billing', not this application's 'orders'",
		"meter orders:fulfilment:shipment:dispatched: two meters have the code",
		`meter orders:storage:object:bytes: the unit "Bytes" must match`,
		"meter orders:storage:object:bytes: the name is 1 to 100 characters",
		"metering: the zero Meter",
	} {
		if !slices.ContainsFunc(got, func(p string) bool { return strings.HasPrefix(p, want) }) {
			t.Errorf("no problem %q in\n%s", want, strings.Join(got, "\n"))
		}
	}
	if len(got) != 6 {
		t.Errorf("%d problems, want 6:\n%s", len(got), strings.Join(got, "\n"))
	}
}

func TestThePlatformDriverNeedsAnEnabledPlatform(t *testing.T) {
	t.Parallel()
	off := meteringtest.New("orders")
	off.Disable()
	_, err := startEnv(t, envOptions{platform: off})
	if got := problems(err); len(got) != 1 || !strings.Contains(got[0], "metering.driver: the platform driver needs the FlowCatalyst module") {
		t.Fatalf("problems %q", got)
	}
}

// The first segment of a meter is the application's code on the platform, which may differ from
// the application's name.
func TestTheApplicationIsThePlatformsCode(t *testing.T) {
	t.Parallel()
	_, err := startEnv(t, envOptions{platform: meteringtest.New("shop")})
	got := problems(err)
	if len(got) != 2 || !strings.Contains(got[0], "not this application's 'shop'") {
		t.Fatalf("problems %q", got)
	}
}

func TestTheLogDriverIsForLocalAndTestOnly(t *testing.T) {
	t.Parallel()
	_, err := startEnv(t, envOptions{env: map[string]string{"METERING_DRIVER": "log", "APP_ENV": "production"}, noDB: true})
	got := problems(err)
	if len(got) != 2 || !strings.Contains(got[0], "allowed only when APP_ENV is local or test (it is 'production')") ||
		!strings.Contains(got[1], "metering.WithDatabase") {
		t.Fatalf("problems %q", got)
	}
}

// The log driver: every check is allowed without asking, and each committed USAGE row is logged
// once in place of delivery and marked handled.
func TestTheLogDriverLogsEachRowOnceAndAllowsEveryCheck(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{env: map[string]string{"METERING_DRIVER": "log"}})
	if e.meters.Driver() != metering.DriverLog {
		t.Fatalf("driver %s", e.meters.Driver())
	}
	e.platform.Fail(&metering.RefusedError{Status: 404, Code: "METER_NOT_FOUND"})
	if a := check(t, e, dispatched, 1_000_000, metering.RefuseWhenUnavailable); a != (metering.Allowed{}) {
		t.Fatalf("answer %+v", a)
	}
	if n := len(e.platform.Questions()); n != 0 {
		t.Fatalf("the log driver asked the platform %d times", n)
	}
	d := e.define(t, func(_ context.Context, cx fw.Context, id string) (*usecase.Plan[shipmentEvent], error) {
		rec, err := e.meters.Record(cx, dispatched, 7)
		if err != nil {
			return nil, err
		}
		return usecase.NewPlan(e.dispatched(cx, id), rec), nil
	})
	if _, err := d.Run(t.Context(), e.cx, "shp_5"); err != nil {
		t.Fatal(err)
	}
	// The app's own log loop is running too and may take the row first: wait for the line from
	// whichever pass took it, then pass again to show the row is not logged twice.
	line := `msg="usage recorded (log driver)" module=metering meter=orders:fulfilment:shipment:dispatched quantity=7 client=acme`
	for deadline := time.Now().Add(5 * time.Second); !strings.Contains(e.logs.String(), line) && time.Now().Before(deadline); {
		if err := e.meters.LogPass(t.Context(), e.db); err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := e.meters.LogPass(t.Context(), e.db); err != nil {
		t.Fatal(err)
	}
	logs := e.logs.String()
	if strings.Count(logs, line) != 1 {
		t.Fatalf("want the line once:\n%s", logs)
	}
	var status int
	if err := e.db.Pool().QueryRow(t.Context(), "SELECT status FROM outbox_messages WHERE type = 'USAGE'").Scan(&status); err != nil || status != 1 {
		t.Fatalf("status %d (%v), want 1", status, err)
	}
	if got := e.recorded(t); len(got) != 1 {
		t.Fatalf("Recorded reads a handled row too: %+v", got)
	}
}

func TestDefinitionsAreTheDeclaredMetersInOrder(t *testing.T) {
	t.Parallel()
	app := fw.New("orders", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithConfigDir(t.TempDir()))
	d := metering.Declare(app, rendered, dispatched)
	got := d.Definitions()
	want := []metering.Definition{
		{Code: "orders:documents:document:pages-rendered", Name: "Pages rendered", Unit: "pages"},
		{Code: "orders:fulfilment:shipment:dispatched", Name: "Shipments dispatched", Description: "One per shipment handed to a carrier.", Unit: "count"},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("definitions %+v", got)
	}
}
