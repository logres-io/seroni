package usecase_test

import (
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// A dispatch job can be scheduled and bounded (write-path contract section 7a, amendment
// 2026-12-03): the platform holds it until scheduledFor and expires it at expiresAt. This is the
// framework's durable timer.

func TestAJobIsScheduledAndBoundedOnlyWhenAsked(t *testing.T) {
	t.Parallel()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	plain := jobPayload(t, cx)
	for _, k := range []string{"scheduledFor", "expiresAt"} {
		if _, has := plain[k]; has {
			t.Errorf("%s written without being asked for: %v", k, plain)
		}
	}
	due := time.Date(2026, 12, 6, 9, 30, 0, 0, time.UTC)
	timed := jobPayload(t, cx, usecase.ScheduledFor(due), usecase.ExpiresAt(due.Add(24*time.Hour)))
	if timed["scheduledFor"] != "2026-12-06T09:30:00Z" || timed["expiresAt"] != "2026-12-07T09:30:00Z" {
		t.Errorf("payload %v", timed)
	}
}

func TestTheInstantsAreWrittenInUTCWithJavasFraction(t *testing.T) {
	t.Parallel()
	johannesburg := time.FixedZone("SAST", 2*60*60)
	due := time.Date(2026, 12, 6, 11, 30, 0, 481_000_000, johannesburg)
	p := jobPayload(t, fw.ContextFor(fw.MustClientID("acme")), usecase.ScheduledFor(due))
	if p["scheduledFor"] != "2026-12-06T09:30:00.481Z" {
		t.Errorf("scheduledFor %v, want the UTC instant with a three-digit fraction", p["scheduledFor"])
	}
}

func TestTheTimerFieldsAreWrittenLast(t *testing.T) {
	t.Parallel()
	due := time.Date(2026, 12, 6, 9, 30, 0, 0, time.UTC)
	j, err := usecase.NewDispatchJob("test:things:remind", "https://hooks.example.com/n",
		usecase.IdempotencyKey("remind:ord_1"), usecase.ExpiresAt(due.Add(time.Hour)), usecase.ScheduledFor(due))
	if err != nil {
		t.Fatal(err)
	}
	got := usecase.DispatchJobPayload(fw.ContextFor(fw.MustClientID("acme")), "job-1", j)
	want := `"idempotencyKey":"remind:ord_1","scheduledFor":"2026-12-06T09:30:00Z","expiresAt":"2026-12-06T10:30:00Z"}`
	if !strings.HasSuffix(got, want) {
		t.Errorf("payload\n got %s\nwant it to end %s", got, want)
	}
}

func TestTheTimerFieldsAreChecked(t *testing.T) {
	t.Parallel()
	due := time.Date(2026, 12, 6, 9, 30, 0, 0, time.UTC)
	for name, c := range map[string]struct {
		opts []usecase.JobOption
		want string
	}{
		"a zero scheduledFor":        {[]usecase.JobOption{usecase.ScheduledFor(time.Time{})}, "scheduledFor must be an instant, not the zero time"},
		"a zero expiresAt":           {[]usecase.JobOption{usecase.ExpiresAt(time.Time{})}, "expiresAt must be an instant, not the zero time"},
		"expiry at the due instant":  {[]usecase.JobOption{usecase.ScheduledFor(due), usecase.ExpiresAt(due)}, "expiresAt must be after scheduledFor"},
		"expiry before it is due":    {[]usecase.JobOption{usecase.ScheduledFor(due), usecase.ExpiresAt(due.Add(-time.Second))}, "expiresAt must be after scheduledFor"},
		"the same instant elsewhere": {[]usecase.JobOption{usecase.ScheduledFor(due), usecase.ExpiresAt(due.In(time.FixedZone("SAST", 7200)))}, "expiresAt must be after scheduledFor"},
	} {
		_, err := usecase.NewDispatchJob("test:things:remind", "https://hooks.example.com/n", c.opts...)
		if err == nil || err.Error() != c.want {
			t.Errorf("%s: error %v, want %q", name, err, c.want)
		}
	}
	if _, err := usecase.NewDispatchJob("test:things:remind", "https://hooks.example.com/n", usecase.ExpiresAt(due)); err != nil {
		t.Errorf("an expiry alone was refused: %v", err)
	}
}

func TestDispatchPoolAndConnectionCodes(t *testing.T) {
	t.Parallel()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	due := time.Date(2026, 12, 6, 9, 30, 0, 0, time.UTC)
	j, err := usecase.NewDispatchJob("test:things:remind", "https://hooks.example.com/n",
		usecase.ScheduledFor(due),
		usecase.DispatchPoolCode("workflows"),
		usecase.ConnectionCode("app-conn"))
	if err != nil {
		t.Fatal(err)
	}
	got := usecase.DispatchJobPayload(cx, "job-1", j)
	want := `"scheduledFor":"2026-12-06T09:30:00Z","dispatchPoolCode":"workflows","connectionCode":"app-conn"}`
	if !strings.HasSuffix(got, want) {
		t.Errorf("payload\n got %s\nwant suffix %s", got, want)
	}
	for name, opts := range map[string][]usecase.JobOption{
		"both pool id and code": {usecase.DispatchPoolID("pool1"), usecase.DispatchPoolCode("workflows")},
		"blank pool code":       {usecase.DispatchPoolCode("   ")},
		"both conn id and code": {usecase.ConnectionID("conn1"), usecase.ConnectionCode("app-conn")},
		"blank conn code":       {usecase.ConnectionCode("   ")},
	} {
		if _, err := usecase.NewDispatchJob("test:things:remind", "https://hooks.example.com/n", opts...); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
}
