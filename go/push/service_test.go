package push

import (
	"bytes"
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// A service does not host push streams (push contract section 18, ruling 2026-12-18): its push.driver
// is platform, it contributes no migration set, and the settings of a host are ignored.

func serviceNode(t *testing.T, extra ...map[string]string) (*node, *bytes.Buffer) {
	t.Helper()
	logs := &bytes.Buffer{}
	env := map[string]string{}
	for _, m := range extra {
		maps.Copy(env, m)
	}
	n, err := tryNode(t, platformDatabase(t), nodeConfig{service: true, env: env, logs: logs})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	return n, logs
}

func TestAServiceDefaultsToThePlatformDriverAndContributesNoMigrationSet(t *testing.T) {
	t.Parallel()
	n, _ := serviceNode(t)
	if !n.p.UsesPlatform() {
		t.Fatal("a service with no push.driver does not use the platform driver")
	}
	if slices.Contains(n.migrationModules, ModuleID) {
		t.Errorf("the push module contributed a migration set: %v", n.migrationModules)
	}
	for _, st := range n.settings {
		if st.Key == "push.driver" && (st.State != "DEFAULT" || st.Value != "platform") {
			t.Errorf("push.driver is %+v, want the default platform", st)
		}
	}
	if a := n.call("GET", "/push/keys", ""); a.status != 404 {
		t.Errorf("GET /push/keys: %d, want 404", a.status)
	}
	p, err := New("test:order:ord_1", "order.updated", map[string]any{"status": "paid"})
	if err != nil {
		t.Fatal(err)
	}
	if err := n.p.PublishAlone(t.Context(), fw.ContextFor(fw.MustClientID("acme")), p); err != nil {
		t.Fatal(err)
	}
	if got := outboxPushes(t, n); len(got) != 1 || got[0].group != "test:order:ord_1" {
		t.Errorf("rows %+v, want one PUSH row of the topic", got)
	}
	if c := countRows(t, n, "fw_push_outbox"); c != 0 {
		t.Errorf("fw_push_outbox has %d rows", c)
	}
}

func TestAServiceThatSetsAHostedDriverFailsToStart(t *testing.T) {
	t.Parallel()
	for _, driver := range []string{"postgres", "redis"} {
		t.Run(driver, func(t *testing.T) {
			t.Parallel()
			_, err := tryNode(t, platformDatabase(t), nodeConfig{service: true, env: map[string]string{"PUSH_DRIVER": driver}})
			var se *fw.StartupError
			if !errors.As(err, &se) {
				t.Fatalf("error %v, want a start-up problem", err)
			}
			if len(se.Problems) != 1 || se.Problems[0].Key != "push.driver" || se.Problems[0].Message != problemServiceDriver {
				t.Errorf("problems %+v, want the one problem on push.driver", se.Problems)
			}
			if !strings.Contains(problemServiceDriver, "remove push.driver or set it to platform; the Logres push gateway delivers") {
				t.Errorf("the problem text is %q", problemServiceDriver)
			}
		})
	}
}

func TestAServiceIgnoresHostSettingsWithOneWarningNamingThem(t *testing.T) {
	t.Parallel()
	_, quiet := serviceNode(t)
	if strings.Contains(quiet.String(), "host settings are ignored") {
		t.Errorf("a warning with no host setting set:\n%s", quiet)
	}
	n, logs := serviceNode(t, map[string]string{
		"PUSH_MAX_STREAMS": "10", "PUSH_RETENTION": "1h", "PUSH_STREAM_SECRET": testSecret, "PUSH_MAX_DATA_BYTES": "100",
	})
	if !n.p.UsesPlatform() {
		t.Fatal("the service does not start on the platform driver")
	}
	var lines []string
	for line := range strings.SplitSeq(logs.String(), "\n") {
		if strings.Contains(line, "host settings are ignored") {
			lines = append(lines, line)
		}
	}
	if len(lines) != 1 {
		t.Fatalf("%d warning lines, want 1:\n%s", len(lines), logs)
	}
	if !strings.Contains(lines[0], "level=WARN") || !strings.Contains(lines[0], "push.retention, push.max-streams, push.stream.secret") {
		t.Errorf("the warning: %s", lines[0])
	}
	if strings.Contains(lines[0], "push.max-data-bytes") {
		t.Errorf("the warning names a setting a service uses: %s", lines[0])
	}
}

func TestTheHostSettingsAreEveryPushSettingButTheThreeAServiceUses(t *testing.T) {
	t.Parallel()
	n, _ := serviceNode(t)
	var declared []string
	for _, st := range n.settings {
		if !slices.Contains([]string{"push.driver", "push.max-data-bytes", "push.ticket.key"}, st.Key) {
			declared = append(declared, st.Key)
		}
	}
	slices.Sort(declared)
	want := slices.Sorted(slices.Values(hostSettingKeys))
	if !slices.Equal(declared, want) {
		t.Errorf("declared host settings %v\nhostSettingKeys    %v", declared, want)
	}
}

func TestAHostDefaultsToTheLogDriverAndAServiceDoesNot(t *testing.T) {
	t.Parallel()
	w := newWorld()
	cfg := w.multi()
	cfg.defaultDriver = true
	n := startNode(t, platformDatabase(t), cfg)
	if n.p.UsesPlatform() || n.p.hub == nil {
		t.Error("a multi-application host with no push.driver does not default to the postgres log")
	}
}

// The publish methods outside a use case take the options of the plan step (push contract section 18
// item 3): the push's id, a message group, no message group and a client code reach the PUSH row.
func TestAServicePublishOutsideAUseCaseCarriesTheFourOptions(t *testing.T) {
	t.Parallel()
	n, _ := serviceNode(t)
	cx := fw.ContextFor(fw.MustClientID("acme"))
	mk := func(n string) Push {
		p, err := New("test:order:ord_1", "order.updated", map[string]any{"n": n})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	if err := n.p.PublishAlone(t.Context(), cx, mk("a"), usecase.PushID("push_a"), usecase.PushMessageGroup("orders"), usecase.PushClientCode("globex")); err != nil {
		t.Fatal(err)
	}
	if err := n.p.PublishBatchAlone(t.Context(),
		Publication{Context: cx, Push: mk("b"), Options: []usecase.PushOption{usecase.PushID("push_b"), usecase.PushUngrouped()}},
		Publication{Context: cx, Push: mk("c")},
	); err != nil {
		t.Fatal(err)
	}
	got := outboxPushes(t, n)
	if len(got) != 3 {
		t.Fatalf("%d rows, want 3: %+v", len(got), got)
	}
	byN := map[string]outboxRow{}
	for _, r := range got {
		for _, k := range []string{"a", "b", "c"} {
			if strings.Contains(r.payload, `"n":"`+k+`"`) {
				byN[k] = r
			}
		}
	}
	a, b, c := byN["a"], byN["b"], byN["c"]
	if a.id != "push_a" || !a.hasGroup || a.group != "orders" || !strings.Contains(a.payload, `"clientCode":"globex"`) || !strings.Contains(a.payload, `"pushId":"push_a"`) {
		t.Errorf("row a is %+v, want id push_a, group orders, clientCode globex", a)
	}
	if b.id != "push_b" || b.hasGroup || !strings.Contains(b.payload, `"clientCode":"acme"`) {
		t.Errorf("row b is %+v, want id push_b, no message group, the Context's client", b)
	}
	if c.id == "" || !c.hasGroup || c.group != "test:order:ord_1" {
		t.Errorf("row c is %+v, want a generated id and the topic as the group", c)
	}

	// A refused option refuses the publish and writes nothing.
	err := n.p.PublishAlone(t.Context(), cx, mk("d"), usecase.PushID("not an id"))
	if ipe, ok := errors.AsType[*InvalidPushError](err); !ok {
		t.Errorf("an invalid push id answered %v, want an *InvalidPushError", err)
	} else if ipe.Reason != "PUSH_ID_INVALID" {
		t.Errorf("an invalid push id answered reason %q, want PUSH_ID_INVALID", ipe.Reason)
	}
	if len(outboxPushes(t, n)) != 3 {
		t.Error("a refused publish wrote a row")
	}
}

// A host's log has no message group, id or client code, so a host refuses the options.
func TestAHostRefusesPublishOptions(t *testing.T) {
	t.Parallel()
	n := startNode(t, platformDatabase(t), nodeConfig{})
	p, err := New("test:order:ord_1", "order.updated", map[string]any{"status": "paid"})
	if err != nil {
		t.Fatal(err)
	}
	cx := fw.ContextFor(fw.MustClientID("acme"))
	if err := n.p.PublishAlone(t.Context(), cx, p, usecase.PushID("push_a")); !errors.Is(err, ErrHostOptions) {
		t.Errorf("Publish with an option on a host: %v, want ErrHostOptions", err)
	}
	if err := n.p.PublishBatchAlone(t.Context(), Publication{Context: cx, Push: p, Options: []usecase.PushOption{usecase.PushUngrouped()}}); !errors.Is(err, ErrHostOptions) {
		t.Errorf("PublishBatch with an option on a host: %v, want ErrHostOptions", err)
	}
	if c := countRows(t, n, "fw_push_outbox"); c != 0 {
		t.Errorf("the host wrote %d rows for refused publishes", c)
	}
}
