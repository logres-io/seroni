package logres_test

import (
	"context"
	"encoding/json/jsontext"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
)

// The client lifecycle over the platform's wire (tenant-lifecycle contract sections 4, 8 and 9):
// the announcement delivered, signed, to the named endpoint client-lifecycle; the registry asking
// the platform's client-state routes; the gate of the receivers; and an offboarding to its report.

type clRig struct {
	*lrRig
	registry  *clientlifecycle.Registry
	lifecycle *fakeplatform.Lifecycle
	ran       atomic.Int32
	seq       int
}

func startLifecycle(t *testing.T) *clRig {
	t.Helper()
	p := newFakePlatform(t)
	var now atomic.Pointer[fwtest.Clock]
	p.lifecycle = fakeplatform.NewLifecycle("orders", func() time.Time {
		if c := now.Load(); c != nil {
			return c.Now()
		}
		return testNow
	})
	cr := &clRig{lifecycle: p.lifecycle}
	var cl *clientlifecycle.Declared
	lr, err := startLongRuns(t, fwtest.NewDatabase(t).URL, map[string]string{
		"CLIENT_LIFECYCLE_MIN_WAIT": "0s", "CLIENT_LIFECYCLE_PURGE_LEAD": "1h",
	}, lrOptions{
		platform: p,
		declare:  func(app *fw.App) { cl = clientlifecycle.Declare(app, nil) },
		built: func(lr *lrRig, fc *logres.Platform) error {
			db := lr.mainDB
			reg, err := cl.Build(t.Context(), lr.boot, db, lr.runner, lr.runs)
			if err != nil {
				return err
			}
			cr.registry = reg
			if err := logres.ServeClientLifecycle(fc, reg); err != nil {
				return err
			}
			return logres.OnDispatch(fc.Receivers(), "orders:sales:order:*",
				func(context.Context, fw.Context, logres.Delivery[jsontext.Value]) (logres.DispatchResult, error) {
					cr.ran.Add(1)
					return logres.Ack{}, nil
				})
		},
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	now.Store(lr.clock)
	cr.lrRig = lr
	return cr
}

// announce delivers platform:lifecycle:client:changed for a client, signed, to the module's endpoint.
func (c *clRig) announce(clientID string) reply {
	c.t.Helper()
	c.seq++
	job := fakeplatform.AnnouncementJob("0ANNOUNCE"+strings.Repeat("0", 4)+string(rune('A'+c.seq)), clientID)
	req, err := fakeplatform.DeliverTo(c.t.Context(), receivers, clientlifecycle.EndpointName,
		fakeplatform.Signing{Secret: testSecret, At: c.clock.Now()}, job)
	if err != nil {
		c.t.Fatal(err)
	}
	return c.postRequest(req)
}

// order delivers an application job for a client to the default endpoint.
func (c *clRig) order(client string) reply {
	c.t.Helper()
	c.seq++
	job := fakeplatform.Job{ID: "0ORDER" + string(rune('A'+c.seq)), Code: "orders:sales:order:created", Client: client, Data: `{}`}
	req, err := fakeplatform.Deliver(c.t.Context(), receivers, fakeplatform.Signing{Secret: testSecret, At: c.clock.Now()}, job)
	if err != nil {
		c.t.Fatal(err)
	}
	return c.postRequest(req)
}

// drain delivers every job in the outbox to its endpoint until a pass acknowledges none.
func (c *clRig) drain() {
	c.t.Helper()
	for range 200 {
		progress := false
		for _, j := range c.jobs() {
			endpoint := clientlifecycle.EndpointName
			if strings.Contains(j.payload, `/dispatch/`+lrEndpoint+`"`) {
				endpoint = lrEndpoint
			}
			if got := c.deliver(j, endpoint); got.status != 200 {
				c.t.Fatalf("delivery to %s: %d %s\nlogs:\n%s", endpoint, got.status, got.body, c.logs.all())
			}
			if c.delivered[j.id] {
				progress = true
			}
		}
		if !progress {
			return
		}
	}
	c.t.Fatal("the deliveries did not come to rest")
}

func (c *clRig) state(client string) clientlifecycle.State {
	c.t.Helper()
	cx := fw.ContextFor(fw.MustClientID(client))
	// the gate's answer is the observable state: read the row through the module
	row, found, err := c.registry.State(c.t.Context(), cx.Client())
	if err != nil || !found {
		c.t.Fatalf("state of %s: %v %v", client, found, err)
	}
	return row.State
}

func TestTheClientLifecycleOverThePlatformsWire(t *testing.T) {
	c := startLifecycle(t)
	at := func(d time.Duration) time.Time { return c.clock.Now().Add(d) }
	acme := fakeplatform.ClientState{ClientID: "clt_0ACME", Identifier: "acme", Status: "ACTIVE", Enabled: true, EntitledAt: at(-time.Hour), Revision: 1}
	c.lifecycle.Set(acme)

	// the announcement is a hint: the module reads the client's state and applies it
	if got := c.announce("clt_0ACME"); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("announcement: %d %s", got.status, got.body)
	}
	if s := c.state("acme"); s != clientlifecycle.Active {
		t.Fatalf("acme is %s", s)
	}
	if got := c.order("acme"); got.body != `{"ack":true}` || c.ran.Load() != 1 {
		t.Fatalf("an ACTIVE client's delivery: %s (ran %d)", got.body, c.ran.Load())
	}

	// suspended: a delivery for the client is deferred, its handler not run
	acme.Status, acme.Revision = "SUSPENDED", 2
	c.lifecycle.Set(acme)
	c.announce("clt_0ACME")
	if s := c.state("acme"); s != clientlifecycle.Suspended {
		t.Fatalf("acme is %s", s)
	}
	if got := c.order("acme"); got.body != `{"ack":false,"delaySeconds":900}` || c.ran.Load() != 1 {
		t.Fatalf("a suspended client's delivery: %s (ran %d)", got.body, c.ran.Load())
	}
	// a client no row knows is deferred a minute, while the platform is asked
	if got := c.order("zeta"); got.status != 422 || !strings.Contains(got.body, "does not serve") {
		t.Fatalf("an unknown client's delivery: %d %s", got.status, got.body)
	}

	// offboarding: announced, the date two hours away; no export hooks, so the export is done at once
	acme.Status, acme.Revision = "ACTIVE", 3
	acme.Offboarding = &fakeplatform.ClientOffboarding{ID: "cof_0ACME", AnnouncedAt: at(0), OffboardDate: at(2 * time.Hour)}
	c.lifecycle.Set(acme)
	c.announce("clt_0ACME")
	if s := c.state("acme"); s != clientlifecycle.Offboarding {
		t.Fatalf("acme is %s", s)
	}
	c.clock.Advance(time.Hour)
	c.drain()
	if s := c.state("acme"); s != clientlifecycle.Purged {
		t.Fatalf("acme is %s after the purge's instant\nlogs:\n%s", s, c.logs.all())
	}
	if claims := c.lifecycle.Claims(); len(claims) != 1 || claims[0] != "cof_0ACME" {
		t.Fatalf("claims: %v", claims)
	}
	reports := c.lifecycle.Reports()
	if len(reports) != 1 || reports[0].KeyDestroyedAt != nil || !reports[0].NoCopyAfter.Equal(reports[0].PurgedAt.Add(30*24*time.Hour)) {
		t.Fatalf("reports: %+v", reports)
	}
	proofs, err := c.registry.Proofs(t.Context(), fw.MustClientID("acme"))
	if err != nil || len(proofs) != 1 || proofs[0].ReportedAt.IsZero() {
		t.Fatalf("proofs: %+v %v", proofs, err)
	}
	// the platform removed the entitlement: its announcement leaves the client PURGED
	if got := c.announce("clt_0ACME"); got.body != `{"ack":true}` {
		t.Fatalf("announcement: %s", got.body)
	}
	if s := c.state("acme"); s != clientlifecycle.Purged {
		t.Fatalf("acme is %s", s)
	}
	if got := c.order("acme"); got.body != `{"ack":true}` || c.ran.Load() != 1 {
		t.Fatalf("a purged client's delivery: %s (ran %d)", got.body, c.ran.Load())
	}

	// the sync carries the module's subscription and event types
	if _, err := c.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatal(err)
	}
	subs, ok := c.platform.syncOf("subscriptions")
	if !ok || !strings.Contains(subs.body, `"code":"client-lifecycle"`) || !strings.Contains(subs.body, clientlifecycle.AnnouncementType) {
		t.Fatalf("the subscriptions sync: %v %s", ok, subs.body)
	}
	types, ok := c.platform.syncOf("event-types")
	if !ok || !strings.Contains(types.body, "orders:lifecycle:client:purged") {
		t.Fatalf("the event types sync: %v", ok)
	}
}

func TestServeClientLifecycleRefusesAStaticRegistry(t *testing.T) {
	var cl *clientlifecycle.Declared
	_, err := startLongRuns(t, fwtest.NewDatabase(t).URL, nil, lrOptions{
		declare: func(app *fw.App) { cl = clientlifecycle.Declare(app, nil) },
		built: func(lr *lrRig, fc *logres.Platform) error {
			db := lr.mainDB
			reg, err := cl.Build(t.Context(), lr.boot, db, lr.runner, lr.runs, clientlifecycle.Static(fw.MustClientID("acme")))
			if err != nil {
				return err
			}
			return logres.ServeClientLifecycle(fc, reg)
		},
	})
	if err == nil || !strings.Contains(err.Error(), "clientlifecycle.Static") {
		t.Fatalf("start: %v", err)
	}
}
