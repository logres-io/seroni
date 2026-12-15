package logres_test

import (
	"encoding/json/v2"
	"maps"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/trace"
)

// logres.Metering (metering contract sections 2 and 5; the platform's metering
// specification sections 2 and 5.2): the quota check against POST /api/usage/check and the meters
// as the sync category METERS.

var (
	meterDispatched = metering.NewMeter("orders:fulfilment:shipment:dispatched", "count", "Shipments dispatched", "One per shipment.")
	meterPages      = metering.NewMeter("orders:documents:document:pages-rendered", "pages", "Pages rendered", "")
)

// noRefusals turns off the module's refusals loop, which reads the outbox: these tests build the
// module without a database.
const noRefusals = "METERING_REFUSALS_INTERVAL"

// meteringRig starts the rig with the metering module (the meters given) built on the platform.
func meteringRig(t *testing.T, o rigOptions, meters ...metering.Meter) (*rig, *metering.Meters) {
	t.Helper()
	if o.env == nil {
		o.env = map[string]string{}
	}
	o.env[noRefusals] = "0s"
	var declared *metering.Declared
	var boot *fw.Boot
	var built *metering.Meters
	o.declare = func(app *fw.App) { declared = metering.Declare(app, meters...) }
	o.buildOpts = func(b *fw.Boot) []logres.BuildOption { boot = b; return nil }
	o.register = func(fc *logres.Platform) error {
		var err error
		built, err = metering.Build(t.Context(), boot, declared, metering.WithPlatform(logres.Metering(fc, declared)))
		return err
	}
	return startRig(t, o), built
}

func TestACheckAsksThePlatformWithTheServiceAccountsToken(t *testing.T) {
	r, meters := meteringRig(t, rigOptions{}, meterDispatched)
	r.platform.respond("usage-check", 200, `{"outcome":"EXCEEDED","meter":"orders:fulfilment:shipment:dispatched","quantity":3,`+
		`"quota":1000,"used":999,"window":"MONTH","windowEndsAt":"2027-01-01T00:00:00Z"}`)
	cx := fw.ContextFor(fw.MustClientID("acme"))
	a, err := meters.Check(t.Context(), cx, meterDispatched, 3, metering.RefuseWhenUnavailable)
	if err != nil {
		t.Fatal(err)
	}
	ends := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	want := metering.Exceeded{Meter: meterDispatched.Code(), Quota: 1000, Used: 999, Window: metering.WindowMonth, WindowEndsAt: ends, RetryAfter: ends.Sub(testNow)}
	if a != want {
		t.Fatalf("answer %+v, want %+v", a, want)
	}
	calls := usageChecks(r.platform)
	if len(calls) != 1 || calls[0].method != "POST" || !strings.HasPrefix(calls[0].header.Get("Authorization"), "Bearer ") {
		t.Fatalf("calls %+v", calls)
	}
	if body := calls[0].body; body != `{"meter":"orders:fulfilment:shipment:dispatched","quantity":3,"clientCode":"acme"}` {
		t.Errorf("body %s", body)
	}
}

func TestAnAllowedAnswerWithAQuotaCarriesTheTightestWindow(t *testing.T) {
	r, meters := meteringRig(t, rigOptions{}, meterDispatched)
	r.platform.respond("usage-check", 200, `{"outcome":"ALLOWED","meter":"orders:fulfilment:shipment:dispatched","quantity":1,`+
		`"remaining":259,"window":"DAY","windowEndsAt":"2026-10-09T00:00:00Z"}`)
	a, err := meters.Check(t.Context(), fw.ContextFor(fw.MustClientID("acme")), meterDispatched, 1, metering.RefuseWhenUnavailable)
	if err != nil {
		t.Fatal(err)
	}
	want := metering.Allowed{Limited: true, Remaining: 259, Window: metering.WindowDay, WindowEndsAt: time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC)}
	if a != want {
		t.Fatalf("answer %+v, want %+v", a, want)
	}
}

func TestARefusedOrFailedCheckIsUnavailable(t *testing.T) {
	for name, tc := range map[string]struct {
		status   int
		body     string
		wantLine string
	}{
		"not synced":      {404, `{"error":"METER_NOT_FOUND","message":"no meter"}`, "ERROR usage check refused"},
		"server error":    {500, `{"error":"INTERNAL"}`, "WARN usage check unavailable"},
		"unknown outcome": {200, `{"outcome":"MAYBE"}`, "WARN usage check unavailable"},
	} {
		t.Run(name, func(t *testing.T) {
			r, meters := meteringRig(t, rigOptions{}, meterDispatched)
			r.platform.respond("usage-check", tc.status, tc.body)
			a, err := meters.Check(t.Context(), fw.ContextFor(fw.MustClientID("acme")), meterDispatched, 1, metering.RefuseWhenUnavailable)
			if err != nil {
				t.Fatal(err)
			}
			if a != (metering.Unavailable{Meter: meterDispatched.Code()}) {
				t.Fatalf("answer %+v", a)
			}
			if !r.logs.has(tc.wantLine) {
				t.Errorf("no %s line:\n%s", tc.wantLine, r.logs.all())
			}
		})
	}
}

func TestACheckIsAClientSpanCarryingItsTraceparent(t *testing.T) {
	var declared *metering.Declared
	var boot *fw.Boot
	var meters *metering.Meters
	r, sink := tracedRig(t, "1", rigOptions{
		env:       map[string]string{noRefusals: "0s"},
		declare:   func(app *fw.App) { declared = metering.Declare(app, meterDispatched) },
		buildOpts: func(b *fw.Boot) []logres.BuildOption { boot = b; return nil },
		register: func(fc *logres.Platform) error {
			var err error
			meters, err = metering.Build(t.Context(), boot, declared, metering.WithPlatform(logres.Metering(fc, declared)))
			return err
		},
	})
	ctx, root := boot.Tracer().Root(t.Context(), trace.Server, "GET /render")
	if _, err := meters.Check(ctx, fw.ContextFor(fw.MustClientID("acme")), meterDispatched, 1, metering.AllowWhenUnavailable); err != nil {
		t.Fatal(err)
	}
	root.End()
	var span trace.SpanData
	var attrs map[string]string
	waitFor(t, "the check's span", func() bool {
		var ok bool
		span, attrs, ok = sink.named("POST flowcatalyst")
		return ok
	})
	if span.Kind != trace.Client || attrs["fw.http.path"] != "/api/usage/check" || attrs["fw.http.service"] != "flowcatalyst" {
		t.Errorf("span %+v %v", span, attrs)
	}
	calls := usageChecks(r.platform)
	if len(calls) != 1 || !strings.Contains(calls[0].header.Get("Traceparent"), span.SpanID.String()) {
		t.Errorf("the request does not carry the span's traceparent: %v", calls[0].header)
	}
}

func TestTheMetersAreSyncedAfterTheFlags(t *testing.T) {
	r, _ := meteringRig(t, rigOptions{}, meterDispatched, meterPages)
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatal(err)
	}
	req, ok := r.platform.syncOf("meters")
	if !ok || req.method != "POST" || req.path != "/api/applications/orders/meters/sync" {
		t.Fatalf("meter sync %+v", req)
	}
	var body struct {
		Meters []map[string]string `json:"meters"`
	}
	if err := json.Unmarshal([]byte(req.body), &body); err != nil {
		t.Fatal(err)
	}
	want := []map[string]string{
		{"code": "orders:fulfilment:shipment:dispatched", "name": "Shipments dispatched", "description": "One per shipment.", "unit": "count"},
		{"code": "orders:documents:document:pages-rendered", "name": "Pages rendered", "description": "", "unit": "pages"},
	}
	if len(body.Meters) != 2 || !maps.Equal(body.Meters[0], want[0]) || !maps.Equal(body.Meters[1], want[1]) {
		t.Errorf("body %s", req.body)
	}
	res, ok := report.Of(logres.CategoryMeters)
	if !ok || res.Outcome != logres.OutcomeSynced || res.Sent != 2 || res.Created != 2 || !strings.HasPrefix(res.Describe(), "METERS") {
		t.Fatalf("result %+v", res)
	}
	if last := report.Categories[len(report.Categories)-1].Category; last != logres.CategoryMeters {
		t.Errorf("the last category is %v", last)
	}
}

func TestADryRunReportsTheMetersAndNoMeterIsNothingToSync(t *testing.T) {
	r, _ := meteringRig(t, rigOptions{}, meterDispatched)
	report, err := r.fc.Sync(t.Context(), logres.SyncDryRun)
	if err != nil {
		t.Fatal(err)
	}
	if res, _ := report.Of(logres.CategoryMeters); res.Outcome != logres.OutcomeWouldSync || len(res.Codes) != 1 || res.Codes[0] != meterDispatched.Code() {
		t.Fatalf("dry run %+v", res)
	}
	if n := len(r.platform.syncs()); n != 0 {
		t.Errorf("a dry run made %d requests", n)
	}

	none, _ := meteringRig(t, rigOptions{})
	report, err = none.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatal(err)
	}
	if res, _ := report.Of(logres.CategoryMeters); res.Outcome != logres.OutcomeSkipped {
		t.Fatalf("no meters: %+v", res)
	}
	if _, sent := none.platform.syncOf("meters"); sent {
		t.Error("an empty list was sent: it would retire every meter")
	}
}

func TestAMeterSyncThePlatformRefusesFailsTheSync(t *testing.T) {
	r, _ := meteringRig(t, rigOptions{}, meterDispatched)
	r.platform.respond("meters", 409, `{"error":"METER_UNIT_CHANGED","message":"the unit of orders:fulfilment:shipment:dispatched cannot change"}`)
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	var se *logres.SyncError
	if !asSyncError(err, &se) {
		t.Fatalf("error %v", err)
	}
	if res, _ := report.Of(logres.CategoryMeters); res.Outcome != logres.OutcomeFailed || !strings.Contains(res.Message, "METER_UNIT_CHANGED") {
		t.Fatalf("result %+v", res)
	}
}

func TestThePlatformDriverIsRefusedWhileTheModuleIsDisabled(t *testing.T) {
	var declared *metering.Declared
	var boot *fw.Boot
	_, err := tryRig(t, rigOptions{
		env:       map[string]string{"FLOWCATALYST_ENABLED": "false", noRefusals: "0s"},
		declare:   func(app *fw.App) { declared = metering.Declare(app, meterDispatched) },
		buildOpts: func(b *fw.Boot) []logres.BuildOption { boot = b; return nil },
		noRoutes:  true,
		register: func(fc *logres.Platform) error {
			_, err := metering.Build(t.Context(), boot, declared, metering.WithPlatform(logres.Metering(fc, declared)))
			return err
		},
	})
	mustFail(t, err, "metering.driver", "the platform driver needs the FlowCatalyst module")
}

// usageChecks are the requests to POST /api/usage/check.
func usageChecks(f *fakePlatform) []recorded {
	out := []recorded{}
	for _, r := range f.requests() {
		if r.path == "/api/usage/check" {
			out = append(out, r)
		}
	}
	return out
}
