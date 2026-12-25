// Package clientlifecycletest stands in for the platform in an application's tests of its client
// lifecycle: it holds what the platform would say about each client (served, suspended, disabled,
// offboarding, deleted), announces every change to the module as the platform does, answers the
// claim and the report of an offboarding, and delivers the dispatch jobs of the module's timers and
// of its long runs from the outbox, the way the platform delivers them to the named dispatch
// endpoints. It is test support: in production the platform does all of this.
//
//	p := clientlifecycletest.New(registry, runs, db, clock, "orders")
//	p.Serve(acme)                // the platform enables the application for the client
//	if _, err := p.Run(ctx); err != nil { ... } // the announcement, the onboarding run's steps
//	p.Offboard(acme, clock.Now().Add(60*24*time.Hour))
//	clock.Advance(59 * 24 * time.Hour)
//	p.Run(ctx)                   // the timer: claim, purge, proof, report
package clientlifecycletest

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/jobrows"
	"seroni.logres.io/go/longrun"
)

// ServicePrincipal is the principal the deliveries run as: the stand-in for the application's
// service account.
const ServicePrincipal = "svc_clientlifecycletest"

// maxDeliveries bounds one [Platform.Run].
const maxDeliveries = 10_000

// ErrUnreachable is what every call to the stand-in answers while [Platform.Unreachable] is on.
var ErrUnreachable = errors.New("clientlifecycletest: the platform cannot be reached")

type client struct {
	state       clientlifecycle.PlatformState
	gone        bool
	offboarding *offboarding
}

type offboarding struct {
	id                string
	announced, date   time.Time
	claimedAt         time.Time
	reportedAt        time.Time
	cancelled, closed bool
	report            clientlifecycle.Proof
}

// Report is a report of a completed purge as the stand-in received it.
type Report struct {
	Client        fw.ClientID
	OffboardingID string
	Proof         clientlifecycle.Proof
	ReportedAt    time.Time
}

// Platform is the stand-in.
type Platform struct {
	registry *clientlifecycle.Registry
	runs     *longrun.Runs
	db       *database.DB
	clock    fw.Clock

	mu          sync.Mutex
	clients     map[fw.ClientID]*client
	byID        map[string]fw.ClientID
	offboarding map[string]*offboarding
	revision    int64
	seq         int
	announce    []string // platform ids whose answer changed
	unreachable bool
	claims      []string
	reports     []Report

	done      map[string]bool
	notBefore map[string]time.Time
}

// Target is the address the stand-in connects the module's endpoint at.
func Target(application string) string {
	return "https://" + application + ".test/fc/dispatch/" + clientlifecycle.EndpointName
}

// New makes a stand-in for one application and connects the registry to it
// (clientlifecycle.Registry.ConnectPlatform). runs must deliver its jobs to an endpoint the
// stand-in reads (longrun.Runs.DeliverTo with any target ending in /dispatch/long-runs); clock is
// the application's clock.
func New(registry *clientlifecycle.Registry, runs *longrun.Runs, db *database.DB, clock fw.Clock, application string) (*Platform, error) {
	p := &Platform{
		registry: registry, runs: runs, db: db, clock: clock,
		clients: map[fw.ClientID]*client{}, byID: map[string]fw.ClientID{}, offboarding: map[string]*offboarding{},
		done: map[string]bool{}, notBefore: map[string]time.Time{},
	}
	if err := registry.ConnectPlatform(source{p}, application, Target(application)); err != nil {
		return nil, err
	}
	return p, nil
}

// Unreachable makes every call to the stand-in fail (true) or answer again (false).
func (p *Platform) Unreachable(on bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.unreachable = on
}

// change applies f to the client's answer (creating the client when it is new), raises the revision
// and queues an announcement. It returns the client's platform id.
func (p *Platform) change(code fw.ClientID, f func(c *client)) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	c, ok := p.clients[code]
	if !ok || c.gone {
		p.seq++
		id := fmt.Sprintf("clt_%013d", p.seq)
		c = &client{state: clientlifecycle.PlatformState{
			PlatformID: id, Client: code, Status: clientlifecycle.PlatformActive, EntitledAt: p.clock.Now(),
		}}
		p.clients[code] = c
		p.byID[id] = code
	}
	f(c)
	p.revision++
	c.state.Revision = p.revision
	p.announce = append(p.announce, c.state.PlatformID)
	return c.state.PlatformID
}

// Serve makes the client ACTIVE with the application enabled: the platform starts serving it.
// A client that was deleted is made again, with a new platform id.
func (p *Platform) Serve(code fw.ClientID) string {
	return p.change(code, func(c *client) { c.state.Status, c.state.Enabled = clientlifecycle.PlatformActive, true })
}

// Suspend sets the client's status SUSPENDED.
func (p *Platform) Suspend(code fw.ClientID) string {
	return p.change(code, func(c *client) { c.state.Status = clientlifecycle.PlatformSuspended })
}

// Deactivate sets the client's status INACTIVE.
func (p *Platform) Deactivate(code fw.ClientID) string {
	return p.change(code, func(c *client) { c.state.Status = clientlifecycle.PlatformInactive })
}

// Disable disables the application for the client.
func (p *Platform) Disable(code fw.ClientID) string {
	return p.change(code, func(c *client) { c.state.Enabled = false })
}

// Delete deletes the client: it is no longer listed and the one-client read answers 404.
func (p *Platform) Delete(code fw.ClientID) {
	p.mu.Lock()
	defer p.mu.Unlock()
	c, ok := p.clients[code]
	if !ok || c.gone {
		return
	}
	c.gone = true
	p.revision++
	p.announce = append(p.announce, c.state.PlatformID)
}

// Restore undoes Delete: the platform knows the client again, under its id and at the revision it had.
// So it is when the application's service account could not reach the client for a while.
func (p *Platform) Restore(code fw.ClientID) {
	p.mu.Lock()
	defer p.mu.Unlock()
	c, ok := p.clients[code]
	if !ok || !c.gone {
		return
	}
	c.gone = false
	p.announce = append(p.announce, c.state.PlatformID)
}

// Offboard announces the client's offboarding for the application with the date given, and returns
// its id (cof_...). The platform's minimum notice is not enforced: a test chooses its dates.
func (p *Platform) Offboard(code fw.ClientID, date time.Time) string {
	var id string
	p.change(code, func(c *client) {
		p.seq++
		id = fmt.Sprintf("cof_%013d", p.seq)
		o := &offboarding{id: id, announced: p.clock.Now(), date: date}
		p.offboarding[id] = o
		c.offboarding = o
		c.state.Offboarding = &clientlifecycle.PlatformOffboarding{ID: id, AnnouncedAt: o.announced, Date: date}
	})
	return id
}

// CancelOffboarding cancels the client's open offboarding, if it has not been claimed.
func (p *Platform) CancelOffboarding(code fw.ClientID) bool {
	p.mu.Lock()
	c, ok := p.clients[code]
	if !ok || c.offboarding == nil || !c.offboarding.claimedAt.IsZero() {
		p.mu.Unlock()
		return false
	}
	p.mu.Unlock()
	p.change(code, func(c *client) {
		c.offboarding.cancelled, c.offboarding.closed = true, true
		c.offboarding, c.state.Offboarding = nil, nil
	})
	return true
}

// DropAnnouncements forgets the queued announcements, as if the platform had lost them: the
// module learns of the changes from its reconcile or its recheck only.
func (p *Platform) DropAnnouncements() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.announce = nil
}

// Claims are the offboarding ids the module claimed, in order.
func (p *Platform) Claims() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.claims)
}

// Reports are the reports of completed purges the module made, in order.
func (p *Platform) Reports() []Report {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.reports)
}

// base is the Context of an announcement's delivery: no client, the service principal.
func base() fw.Context {
	return fw.ServiceContextFor(fw.PlatformClient, fw.MustPrincipalID(ServicePrincipal))
}

// Announce delivers the queued announcements to the module, in order. A delivery the module defers
// stays queued.
func (p *Platform) Announce(ctx context.Context) (int, error) {
	n := 0
	for {
		p.mu.Lock()
		if len(p.announce) == 0 {
			p.mu.Unlock()
			return n, nil
		}
		id := p.announce[0]
		p.mu.Unlock()
		out, err := p.registry.Announced(ctx, base(), id)
		if err != nil {
			return n, err
		}
		if out.RetryIn > 0 {
			return n, nil
		}
		p.mu.Lock()
		p.announce = p.announce[1:]
		p.mu.Unlock()
		n++
	}
}

// Run delivers the queued announcements, then every dispatch job of the module and of the long
// runs that is due by the clock, in the order written, and the jobs those write, until none is due.
// It returns how many deliveries it made.
func (p *Platform) Run(ctx context.Context) (int, error) {
	n, err := p.Announce(ctx)
	if err != nil {
		return n, err
	}
	for n < maxDeliveries {
		rows, err := jobrows.Read(ctx, p.db.Pool(), false, func(target string) bool {
			return strings.HasSuffix(target, "/dispatch/"+longrun.EndpointName) || strings.HasSuffix(target, "/dispatch/"+clientlifecycle.EndpointName)
		})
		if err != nil {
			return n, fmt.Errorf("clientlifecycletest: %w", err)
		}
		rows = slices.DeleteFunc(rows, func(j jobrows.Job) bool { return p.done[j.ID] })
		row, ok := jobrows.Due(rows, p.clock.Now(), p.notBefore)
		if !ok {
			return n, nil
		}
		retry, err := p.deliver(ctx, row)
		if err != nil {
			return n, err
		}
		if retry > 0 {
			p.notBefore[row.ID] = p.clock.Now().Add(retry)
		} else {
			p.done[row.ID] = true
		}
		n++
	}
	return n, errors.New("clientlifecycletest: the deliveries did not come to rest")
}

func (p *Platform) deliver(ctx context.Context, row jobrows.Job) (time.Duration, error) {
	client, err := fw.ParseClientID(row.ClientCode)
	if err != nil {
		return 0, fmt.Errorf("clientlifecycletest: outbox row %s names no client: %w", row.ID, err)
	}
	cx := fw.ServiceContextFor(client, fw.MustPrincipalID(ServicePrincipal))
	if strings.HasSuffix(row.TargetURL, "/dispatch/"+longrun.EndpointName) {
		var d longrun.Delivery
		if err := json.Unmarshal([]byte(row.Payload), &d); err != nil {
			return 0, err
		}
		out, err := p.runs.Deliver(ctx, cx, d)
		return out.RetryIn, err
	}
	var j clientlifecycle.Job
	if err := json.Unmarshal([]byte(row.Payload), &j); err != nil {
		return 0, err
	}
	out, err := p.registry.Deliver(ctx, cx, j)
	return out.RetryIn, err
}

// source is the stand-in as the module's Source.
type source struct{ p *Platform }

func (s source) List(context.Context) ([]clientlifecycle.PlatformState, error) {
	s.p.mu.Lock()
	defer s.p.mu.Unlock()
	if s.p.unreachable {
		return nil, ErrUnreachable
	}
	var out []clientlifecycle.PlatformState
	for _, c := range s.p.clients {
		if !c.gone {
			out = append(out, c.state)
		}
	}
	slices.SortFunc(out, func(a, b clientlifecycle.PlatformState) int { return strings.Compare(a.PlatformID, b.PlatformID) })
	return out, nil
}

func (s source) One(_ context.Context, platformID string) (clientlifecycle.PlatformState, bool, error) {
	s.p.mu.Lock()
	defer s.p.mu.Unlock()
	if s.p.unreachable {
		return clientlifecycle.PlatformState{}, false, ErrUnreachable
	}
	code, ok := s.p.byID[platformID]
	if !ok {
		return clientlifecycle.PlatformState{PlatformID: platformID}, false, nil
	}
	c, ok := s.p.clients[code]
	if !ok || c == nil || c.gone || c.state.PlatformID != platformID {
		return clientlifecycle.PlatformState{PlatformID: platformID}, false, nil
	}
	return c.state, true, nil
}

func (s source) Claim(_ context.Context, id string) (clientlifecycle.ClaimAnswer, error) {
	s.p.mu.Lock()
	defer s.p.mu.Unlock()
	if s.p.unreachable {
		return "", ErrUnreachable
	}
	o, ok := s.p.offboarding[id]
	switch {
	case !ok:
		return clientlifecycle.ClaimUnknown, nil
	case o.cancelled:
		return clientlifecycle.ClaimCancelled, nil
	}
	if o.claimedAt.IsZero() {
		o.claimedAt = s.p.clock.Now()
		s.p.claims = append(s.p.claims, id)
		for _, c := range s.p.clients {
			if c.offboarding == o {
				s.p.revision++
				c.state.Offboarding.ClaimedAt = o.claimedAt
				c.state.Revision = s.p.revision
			}
		}
	}
	return clientlifecycle.ClaimAccepted, nil
}

func (s source) Report(_ context.Context, id string, proof clientlifecycle.Proof) (time.Time, error) {
	s.p.mu.Lock()
	defer s.p.mu.Unlock()
	if s.p.unreachable {
		return time.Time{}, ErrUnreachable
	}
	o, ok := s.p.offboarding[id]
	switch {
	case !ok:
		return time.Time{}, errors.New("404 OFFBOARDING_NOT_FOUND")
	case o.claimedAt.IsZero():
		return time.Time{}, errors.New("409 OFFBOARDING_NOT_CLAIMED")
	case !o.reportedAt.IsZero():
		return o.reportedAt, nil
	}
	o.reportedAt, o.report, o.closed = s.p.clock.Now(), proof, true
	for code, c := range s.p.clients {
		if c.offboarding == o {
			// the entitlement is removed: the client is no longer listed for the application
			c.gone, c.offboarding = true, nil
			s.p.revision++
			s.p.reports = append(s.p.reports, Report{Client: code, OffboardingID: id, Proof: proof, ReportedAt: o.reportedAt})
			s.p.announce = append(s.p.announce, c.state.PlatformID)
		}
	}
	return o.reportedAt, nil
}
