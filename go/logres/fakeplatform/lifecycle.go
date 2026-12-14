package fakeplatform

import (
	"encoding/json/v2"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// ClientState is what the platform says about one client to one application (the platform's
// client-lifecycle spec, section 3.1), as the fake serves it.
type ClientState struct {
	ClientID    string             `json:"clientId"`
	Identifier  string             `json:"identifier"`
	Status      string             `json:"status"`
	Enabled     bool               `json:"enabled"`
	EntitledAt  time.Time          `json:"entitledAt"`
	Offboarding *ClientOffboarding `json:"offboarding,omitzero"`
	Revision    int64              `json:"revision"`
}

// ClientOffboarding is a client's open offboarding for the application.
type ClientOffboarding struct {
	ID           string     `json:"id"`
	AnnouncedAt  time.Time  `json:"announcedAt"`
	OffboardDate time.Time  `json:"offboardDate"`
	ClaimedAt    *time.Time `json:"claimedAt,omitzero"`
}

// OffboardingReport is a report of a completed purge as the fake received it.
type OffboardingReport struct {
	OffboardingID  string
	PurgeStartedAt time.Time  `json:"purgeStartedAt"`
	KeyDestroyedAt *time.Time `json:"keyDestroyedAt,omitzero"`
	PurgedAt       time.Time  `json:"purgedAt"`
	NoCopyAfter    time.Time  `json:"noCopyAfter"`
}

// Lifecycle serves the client-lifecycle routes of one application: the client states, the claim
// and the report of an offboarding. It holds what the test sets; it does not raise revisions or
// write announcements itself (a test delivers platform:lifecycle:client:changed with
// [AnnouncementJob]).
type Lifecycle struct {
	app       string
	mu        sync.Mutex
	states    map[string]ClientState // by clientId
	cancelled map[string]bool
	claims    []string
	reports   []OffboardingReport
	now       func() time.Time
}

// NewLifecycle makes the client-lifecycle routes of the application app, to serve with
// [Lifecycle.Serve] from a stand-in of one's own; [Platform.ClientLifecycle] serves them from the
// fake. now is the time the fake records a claim or a report at.
func NewLifecycle(app string, now func() time.Time) *Lifecycle {
	return &Lifecycle{app: app, states: map[string]ClientState{}, cancelled: map[string]bool{}, now: now}
}

// ClientLifecycle starts serving the client-lifecycle routes of the application app:
// GET /api/applications/{app}/client-states[/{clientId}] and
// POST /api/applications/{app}/client-offboardings/{id}/claim and .../report.
func (p *Platform) ClientLifecycle(app string, now func() time.Time) *Lifecycle {
	l := NewLifecycle(app, now)
	p.RouteMatching("GET", "/api/applications/[^/]+/client-[a-z]+(/[^/]+)*", func(r Recorded) Reply {
		out, _ := l.Serve(r.Method, r.Path, r.Body)
		return out
	})
	p.RouteMatching("POST", "/api/applications/[^/]+/client-[a-z]+(/[^/]+)*", func(r Recorded) Reply {
		out, _ := l.Serve(r.Method, r.Path, r.Body)
		return out
	})
	return l
}

var (
	listPath   = regexp.MustCompile(`^/api/applications/([^/]+)/client-states$`)
	onePath    = regexp.MustCompile(`^/api/applications/([^/]+)/client-states/([^/]+)$`)
	claimPath  = regexp.MustCompile(`^/api/applications/([^/]+)/client-offboardings/([^/]+)/claim$`)
	reportPath = regexp.MustCompile(`^/api/applications/([^/]+)/client-offboardings/([^/]+)/report$`)
)

// Serve answers one request to the client-lifecycle routes; false when it is not one of them (or
// for another application).
func (l *Lifecycle) Serve(method, path, body string) (Reply, bool) {
	match := func(re *regexp.Regexp) (string, bool) {
		m := re.FindStringSubmatch(path)
		if m == nil || m[1] != l.app {
			return "", false
		}
		return m[len(m)-1], true
	}
	switch method {
	case http.MethodGet:
		if _, ok := match(listPath); ok {
			return l.list(), true
		}
		if id, ok := match(onePath); ok {
			return l.one(id), true
		}
	case http.MethodPost:
		if id, ok := match(claimPath); ok {
			return l.claim(id), true
		}
		if id, ok := match(reportPath); ok {
			return l.report(id, body), true
		}
	}
	return Reply{Status: http.StatusNotFound}, false
}

// Set puts a client's state (by its ClientID), replacing what was there.
func (l *Lifecycle) Set(s ClientState) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.states[s.ClientID] = s
}

// Remove deletes a client: it is no longer listed and its read answers 404 CLIENT_STATE_NOT_FOUND.
func (l *Lifecycle) Remove(clientID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.states, clientID)
}

// Cancel marks an offboarding cancelled: a claim answers CANCELLED. Set the client's state without
// the offboarding as well.
func (l *Lifecycle) Cancel(offboardingID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cancelled[offboardingID] = true
}

// Claims are the offboarding ids claimed, in order (a repeated claim once).
func (l *Lifecycle) Claims() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.claims)
}

// Reports are the reports received, in order.
func (l *Lifecycle) Reports() []OffboardingReport {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.reports)
}

func reply(status int, v any) Reply {
	b, err := json.Marshal(v)
	if err != nil {
		return Reply{Status: http.StatusInternalServerError}
	}
	return Reply{Status: status, Body: string(b)}
}

func (l *Lifecycle) list() Reply {
	l.mu.Lock()
	defer l.mu.Unlock()
	items := make([]ClientState, 0, len(l.states))
	for _, s := range l.states {
		items = append(items, s)
	}
	slices.SortFunc(items, func(a, b ClientState) int { return strings.Compare(a.ClientID, b.ClientID) })
	return reply(http.StatusOK, map[string]any{"items": items})
}

func (l *Lifecycle) one(id string) Reply {
	l.mu.Lock()
	defer l.mu.Unlock()
	s, ok := l.states[id]
	if !ok {
		return reply(http.StatusNotFound, map[string]string{"error": "CLIENT_STATE_NOT_FOUND", "message": "No such client state."})
	}
	return reply(http.StatusOK, s)
}

// offboarding finds the open offboarding with an id; the client's id is returned with it.
func (l *Lifecycle) offboarding(id string) (string, *ClientOffboarding) {
	for cid, s := range l.states {
		if s.Offboarding != nil && s.Offboarding.ID == id {
			return cid, s.Offboarding
		}
	}
	return "", nil
}

func (l *Lifecycle) claim(id string) Reply {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cancelled[id] {
		return reply(http.StatusOK, map[string]string{"result": "CANCELLED"})
	}
	cid, o := l.offboarding(id)
	if o == nil {
		return reply(http.StatusOK, map[string]string{"result": "UNKNOWN"})
	}
	if o.ClaimedAt == nil {
		at := l.now().UTC()
		o.ClaimedAt = &at
		s := l.states[cid]
		s.Revision++
		l.states[cid] = s
		l.claims = append(l.claims, id)
	}
	return reply(http.StatusOK, map[string]any{"result": "ACCEPTED", "claimedAt": *o.ClaimedAt})
}

func (l *Lifecycle) report(id, body string) Reply {
	l.mu.Lock()
	defer l.mu.Unlock()
	cid, o := l.offboarding(id)
	if o == nil {
		return reply(http.StatusNotFound, map[string]string{"error": "OFFBOARDING_NOT_FOUND", "message": "No such offboarding."})
	}
	if o.ClaimedAt == nil {
		return reply(http.StatusConflict, map[string]string{"error": "OFFBOARDING_NOT_CLAIMED", "message": "The offboarding is not claimed."})
	}
	var r OffboardingReport
	if err := json.Unmarshal([]byte(body), &r); err != nil || r.PurgeStartedAt.IsZero() || r.PurgedAt.IsZero() || r.NoCopyAfter.IsZero() {
		return reply(http.StatusBadRequest, map[string]string{"error": "REPORT_INSTANT_REQUIRED", "message": "An instant is missing."})
	}
	r.OffboardingID = id
	l.reports = append(l.reports, r)
	// the entitlement is removed: the client is no longer listed for the application
	delete(l.states, cid)
	return reply(http.StatusOK, map[string]any{"reportedAt": l.now().UTC()})
}

// AnnouncementJob is the platform's announcement that the application's answer about a client
// changed: the event platform:lifecycle:client:changed with data {"clientId"}, no client, for the
// named dispatch endpoint client-lifecycle (deliver it with [DeliverTo]).
func AnnouncementJob(jobID, clientID string) Job {
	return Job{
		ID: jobID, Code: "platform:lifecycle:client:changed", Source: "platform:lifecycle",
		Subject: "platform.client." + clientID, MessageGroup: "platform:client-lifecycle:" + clientID,
		Data: `{"clientId":"` + clientID + `"}`, ContentType: "application/json",
	}
}
