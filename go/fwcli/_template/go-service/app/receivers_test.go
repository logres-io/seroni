package app_test

import (
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"

	"example.com/sample/service/sampleitem"
)

// The platform's side, with the fake platform: the review timer delivered to its named endpoint,
// signed as the platform signs it, and the definitions `sync` sends.

const signingSecret = "test-only-signing-secret"

func startWithPlatform(t *testing.T) (*site, *fakeplatform.Platform) {
	t.Helper()
	p := fakeplatform.Start()
	t.Cleanup(p.Close)
	s := startSite(t, map[string]string{
		"FLOWCATALYST_ENABLED":                  "true",
		"FLOWCATALYST_SYNC_ON_BOOT":             "false",
		"FLOWCATALYST_BASE_URL":                 p.BaseURL(),
		"FLOWCATALYST_CLIENT_ID":                fakeplatform.ClientID,
		"FLOWCATALYST_CLIENT_SECRET":            fakeplatform.ClientSecret,
		"FLOWCATALYST_RECEIVERS_SIGNING_SECRET": signingSecret,
	})
	return s, p
}

// timer is the review timer the Open use case wrote to the outbox, as the platform would deliver it.
func (s *site) timer() fakeplatform.Job {
	s.t.Helper()
	var payload string
	if err := s.built.DB.Pool().QueryRow(s.t.Context(), `SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id DESC LIMIT 1`).Scan(&payload); err != nil {
		s.t.Fatal(err)
	}
	job, err := fakeplatform.JobFromOutbox(payload)
	if err != nil {
		s.t.Fatal(err)
	}
	return job
}

func (s *site) deliver(job fakeplatform.Job) answer {
	s.t.Helper()
	req, err := fakeplatform.DeliverTo(s.t.Context(), s.base+"/fc", sampleitem.ReviewEndpoint, fakeplatform.Signing{Secret: signingSecret, At: s.clock.Now()}, job)
	if err != nil {
		s.t.Fatal(err)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		s.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return answer{res.StatusCode, res.Header, string(b)}
}

func (s *site) item(itemID string) string {
	s.t.Helper()
	var out string
	if err := s.built.DB.Pool().QueryRow(s.t.Context(), `SELECT version || ':' || status || ':' || flagged FROM sample_items WHERE id = $1`, itemID).Scan(&out); err != nil {
		s.t.Fatal(err)
	}
	return out
}

func TestTheReviewTimerFlagsTheItemOnceAndIsAckedEveryTime(t *testing.T) {
	s, _ := startWithPlatform(t)
	opened := s.postJSON("/api/sample-items", s.person("acme", editor), `{"title":"Review me"}`)
	if opened.status != 201 {
		t.Fatalf("open: %d %s", opened.status, opened.body)
	}
	itemID := opened.json(t)["id"].(string) //nolint:forcetypeassert // a view's id is a string
	job := s.timer()
	s.clock.Advance(sampleitem.ReviewAfter)

	if a := s.deliver(job); a.status != 200 {
		t.Fatalf("delivery: %d %s", a.status, a.body)
	}
	if got := s.item(itemID); got != "2:OPEN:true" {
		t.Errorf("after the timer: %s", got)
	}
	// The platform delivers at least once: the same job again changes nothing and is acked.
	if a := s.deliver(job); a.status != 200 {
		t.Fatalf("second delivery: %d %s", a.status, a.body)
	}
	if got := s.item(itemID); got != "2:OPEN:true" {
		t.Errorf("after a second delivery: %s", got)
	}
}

func TestAnUnusableDeliveryIsRejected(t *testing.T) {
	s, _ := startWithPlatform(t)
	if a := s.postJSON("/api/sample-items", s.person("acme", editor), `{"title":"Real"}`); a.status != 201 {
		t.Fatal(a.body)
	}
	job := s.timer()
	job.ID = "job-unusable"
	job.Data = `{"id":"not-an-id"}`
	a := s.deliver(job)
	if a.status != 422 || a.json(t)["error"] != "REJECTED" {
		t.Errorf("an unusable delivery: %d %s", a.status, a.body)
	}
}

func TestADeliveryWithoutTheSignatureIsRefused(t *testing.T) {
	s, _ := startWithPlatform(t)
	a := s.call("POST", "/fc/dispatch/"+sampleitem.ReviewEndpoint, `{}`, "Content-Type", "application/json")
	if a.status != 401 {
		t.Errorf("unsigned: %d %s", a.status, a.body)
	}
}

// The definitions validate (logres.Build refuses the start otherwise, with a *fw.StartupError
// naming each problem), and `sync --dry-run` names what `sync` would send.
func TestTheSyncWouldSendTheEventTypesAndTheRoles(t *testing.T) {
	s, p := startWithPlatform(t)
	// Start-up checks the credentials in the background; let that token request land before
	// forgetting what was sent, or it would count as the dry run's.
	for deadline := time.Now().Add(10 * time.Second); p.TokenRequests() == 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("start-up never asked the platform for a token")
		}
	}
	p.Clear()
	report, err := s.built.Platform.Sync(t.Context(), logres.SyncDryRun)
	if err != nil {
		t.Fatal(err)
	}
	text := strings.Join(report.Describe(), "\n")
	for _, want := range []string{
		sampleitem.OpenedType.String(), sampleitem.ClosedType.String(), sampleitem.FlaggedType.String(), "viewer", "editor", "admin",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("the dry run does not name %s:\n%s", want, text)
		}
	}
	if n := len(p.Requests()); n != 0 {
		t.Errorf("a dry run sent %d requests", n)
	}
}
