package logres

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
)

// The platform's answers about the clients of this application (tenant-lifecycle contract section
// 4.1; the platform's docs/client-lifecycle-spec.md sections 3 and 6). They go over plain HTTP with
// the service account's token: the module's go-sdk version has no methods for these routes.

type wireClientState struct {
	ClientID    string    `json:"clientId"`
	Identifier  string    `json:"identifier"`
	Status      string    `json:"status"`
	Enabled     bool      `json:"enabled"`
	EntitledAt  time.Time `json:"entitledAt"`
	Offboarding *struct {
		ID           string     `json:"id"`
		AnnouncedAt  time.Time  `json:"announcedAt"`
		OffboardDate time.Time  `json:"offboardDate"`
		ClaimedAt    *time.Time `json:"claimedAt"`
	} `json:"offboarding"`
	Revision int64 `json:"revision"`
}

func (w wireClientState) state() (clientlifecycle.PlatformState, error) {
	client, err := fw.ParseClientID(w.Identifier)
	if err != nil {
		return clientlifecycle.PlatformState{}, fmt.Errorf("the platform answered a client whose identifier is not a client code: %w", err)
	}
	if w.ClientID == "" {
		return clientlifecycle.PlatformState{}, errors.New("the platform answered a client without its id")
	}
	s := clientlifecycle.PlatformState{
		PlatformID: w.ClientID, Client: client, Status: w.Status, Enabled: w.Enabled, EntitledAt: w.EntitledAt.UTC(), Revision: w.Revision,
	}
	switch w.Status {
	case clientlifecycle.PlatformActive, clientlifecycle.PlatformSuspended, clientlifecycle.PlatformInactive:
	default:
		return clientlifecycle.PlatformState{}, fmt.Errorf("the platform answered a client status '%s' this version does not know", clean(w.Status, 40))
	}
	if o := w.Offboarding; o != nil {
		if o.ID == "" || o.AnnouncedAt.IsZero() || o.OffboardDate.IsZero() {
			return clientlifecycle.PlatformState{}, errors.New("the platform answered an offboarding without its id, announcement or date")
		}
		s.Offboarding = &clientlifecycle.PlatformOffboarding{ID: o.ID, AnnouncedAt: o.AnnouncedAt.UTC(), Date: o.OffboardDate.UTC()}
		if o.ClaimedAt != nil {
			s.Offboarding.ClaimedAt = o.ClaimedAt.UTC()
		}
	}
	return s, nil
}

// lifecycleSource is the platform as the client lifecycle's [clientlifecycle.Source].
type lifecycleSource struct{ c *PlatformClient }

var _ clientlifecycle.Source = lifecycleSource{}

func (s lifecycleSource) List(ctx context.Context) ([]clientlifecycle.PlatformState, error) {
	h, err := s.c.admin()
	if err != nil {
		return nil, err
	}
	raw, err := h.read(ctx, s.c.appPath()+"/client-states")
	if err != nil {
		return nil, err
	}
	w, err := parseAs[struct {
		Items []wireClientState `json:"items"`
	}](raw)
	if err != nil {
		return nil, err
	}
	out := make([]clientlifecycle.PlatformState, 0, len(w.Items))
	for _, item := range w.Items {
		st, err := item.state()
		if err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, nil
}

func (s lifecycleSource) One(ctx context.Context, platformID string) (clientlifecycle.PlatformState, bool, error) {
	h, err := s.c.admin()
	if err != nil {
		return clientlifecycle.PlatformState{}, false, err
	}
	raw, err := h.read(ctx, s.c.appPath()+"/client-states/"+pathSegment(platformID))
	if pe, ok := errors.AsType[*PlatformError](err); ok && pe.Status() == http.StatusNotFound && pe.Code() == "CLIENT_STATE_NOT_FOUND" {
		return clientlifecycle.PlatformState{PlatformID: platformID}, false, nil
	}
	if err != nil {
		return clientlifecycle.PlatformState{}, false, err
	}
	w, err := parseAs[wireClientState](raw)
	if err != nil {
		return clientlifecycle.PlatformState{}, false, err
	}
	st, err := w.state()
	return st, err == nil, err
}

func (s lifecycleSource) Claim(ctx context.Context, offboardingID string) (clientlifecycle.ClaimAnswer, error) {
	h, err := s.c.admin()
	if err != nil {
		return "", err
	}
	raw, err := h.exchange(ctx, "POST", s.c.appPath()+"/client-offboardings/"+pathSegment(offboardingID)+"/claim", query{}, map[string]any{}, plainKind)
	if err != nil {
		return "", err
	}
	w, err := parseAs[struct {
		Result string `json:"result"`
	}](raw)
	if err != nil {
		return "", err
	}
	switch a := clientlifecycle.ClaimAnswer(w.Result); a {
	case clientlifecycle.ClaimAccepted, clientlifecycle.ClaimCancelled, clientlifecycle.ClaimUnknown:
		return a, nil
	}
	return "", fmt.Errorf("the platform answered a claim with '%s', which this version does not know", clean(w.Result, 40))
}

func (s lifecycleSource) Report(ctx context.Context, offboardingID string, p clientlifecycle.Proof) (time.Time, error) {
	h, err := s.c.admin()
	if err != nil {
		return time.Time{}, err
	}
	body := map[string]any{
		"purgeStartedAt": p.PurgeStartedAt.UTC().Format(time.RFC3339Nano),
		"purgedAt":       p.PurgedAt.UTC().Format(time.RFC3339Nano),
		"noCopyAfter":    p.NoCopyAfter.UTC().Format(time.RFC3339Nano),
	}
	if !p.KeyDestroyedAt.IsZero() {
		body["keyDestroyedAt"] = p.KeyDestroyedAt.UTC().Format(time.RFC3339Nano)
	}
	raw, err := h.exchange(ctx, "POST", s.c.appPath()+"/client-offboardings/"+pathSegment(offboardingID)+"/report", query{}, body, plainKind)
	if err != nil {
		return time.Time{}, err
	}
	w, err := parseAs[struct {
		ReportedAt time.Time `json:"reportedAt"`
	}](raw)
	if err != nil {
		return time.Time{}, err
	}
	return w.ReportedAt.UTC(), nil
}

// LifecycleSubscription is the code of the subscription [ServeClientLifecycle] adds: the platform's
// announcements, delivered to the named dispatch endpoint client-lifecycle.
const LifecycleSubscription = "client-lifecycle"

type announcement struct {
	ClientID string `json:"clientId"`
}

// ServeClientLifecycle connects the client lifecycle to the platform (tenant-lifecycle contract
// sections 4 and 12): the registry asks the platform for the clients' state, claims and reports
// offboardings through the application's service account; the platform's announcement
// platform:lifecycle:client:changed and the module's own timers ({application}:client-lifecycle:*)
// are delivered to the named dispatch endpoint client-lifecycle; the sync sends a client-less
// subscription to the announcement (code [LifecycleSubscription]) and the module's event types
// ({application}:lifecycle:client:*); and every other delivery passes the registry's gate (a held
// client's delivery is deferred, a closed client's acknowledged without running), except the
// module's own and those of its long-run kinds.
//
// Call it in the build function, after [Build] and the lifecycle's Build, before [Platform.Routes].
// It needs flowcatalyst.subscription-target-base-url and the receivers. With the module disabled
// it fails: a registry that is not static needs the platform.
func ServeClientLifecycle(p *Platform, r *clientlifecycle.Registry) error {
	if r.Static() {
		return &fw.StartupError{Problems: []fw.Problem{{
			Module: ModuleID, Key: "ServeClientLifecycle",
			Message: "the client lifecycle names its clients in code (clientlifecycle.Static); it cannot also take them from the platform",
		}}}
	}
	if !p.client.Enabled() {
		return &fw.StartupError{Problems: []fw.Problem{{
			Module: ModuleID, Key: p.s.enabled.Setting().Key(),
			Message: "must be true for the client lifecycle to take its clients from the platform; without the platform, build it with clientlifecycle.Static",
		}}}
	}
	var problems []fw.Problem
	if p.targetBase == "" {
		problems = append(problems, fw.Problem{
			Module: ModuleID, Key: p.s.targetBaseURL.Setting().Key(),
			Message: "required by the client lifecycle: the platform delivers its announcements and the module's timers to this service's own receiver",
		})
	}
	if !p.s.rEnabled.Get(p.b) {
		problems = append(problems, fw.Problem{
			Module: ModuleID, Key: p.s.rEnabled.Setting().Key(),
			Message: "must be true for the client lifecycle: its announcements and timers are delivered to the receivers",
		})
	}
	if len(problems) > 0 {
		return &fw.StartupError{Problems: problems}
	}
	for _, s := range p.catalog.subscriptions {
		if s.Code == LifecycleSubscription {
			return fmt.Errorf("a subscription '%s' is already declared: ServeClientLifecycle is called once", LifecycleSubscription)
		}
	}
	app := p.client.app.String()
	target, err := p.DispatchTarget(clientlifecycle.EndpointName)
	if err == nil {
		err = r.ConnectPlatform(lifecycleSource{c: p.client}, app, target)
	}
	if err != nil {
		return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: p.s.targetBaseURL.Setting().Key(), Message: err.Error()}}}
	}
	answer := func(d clientlifecycle.Disposition) DispatchResult {
		if d.RetryIn > 0 {
			return Defer{Delay: d.RetryIn}
		}
		return Ack{}
	}
	err = OnDispatchNamed(p.recv, clientlifecycle.EndpointName, clientlifecycle.AnnouncementType,
		func(ctx context.Context, cx fw.Context, d Delivery[announcement]) (DispatchResult, error) {
			if !strings.HasPrefix(d.Data.ClientID, "clt_") {
				return Reject{Reason: "the announcement names no client id"}, nil
			}
			out, err := r.Announced(ctx, cx, d.Data.ClientID)
			if err != nil {
				return nil, err
			}
			return answer(out), nil
		})
	if err != nil {
		return err
	}
	err = OnDispatchNamed(p.recv, clientlifecycle.EndpointName, clientlifecycle.JobCodePattern(app),
		func(ctx context.Context, cx fw.Context, d Delivery[clientlifecycle.Job]) (DispatchResult, error) {
			if cx.Client() == PlatformClientID {
				return Reject{Reason: "a job of the client lifecycle names no client"}, nil
			}
			out, err := r.Deliver(ctx, cx, d.Data)
			if err != nil {
				return nil, err
			}
			return answer(out), nil
		})
	if err != nil {
		return err
	}
	p.catalog.subscriptions = append(p.catalog.subscriptions, Subscription{
		Code: LifecycleSubscription, Name: "Client lifecycle",
		Description: "The platform's announcements that this application's answer about a client changed, delivered to the named dispatch endpoint 'client-lifecycle'.",
		Target:      p.s.rPath.Get(p.b) + "/dispatch/" + clientlifecycle.EndpointName,
		EventTypes:  []string{clientlifecycle.AnnouncementType},
	})
	p.declareLifecycleEvents(app)
	exempt := map[string]bool{}
	for _, kind := range clientlifecycle.RunKinds() {
		exempt[app+":long-run:"+kind] = true
	}
	p.recv.gateClients(&deliveryGate{
		exempt: func(endpoint, eventType string) bool {
			return endpoint == clientlifecycle.EndpointName || (endpoint == longrun.EndpointName && exempt[eventType])
		},
		admit: func(ctx context.Context, cx fw.Context) (DispatchResult, error) {
			a, err := r.Admit(ctx, cx)
			if err != nil {
				return nil, err
			}
			switch a := a.(type) {
			case clientlifecycle.Hold:
				return Defer{Delay: a.Delay}, nil
			case clientlifecycle.Drop:
				return Ack{}, nil
			case clientlifecycle.Refuse:
				return Reject{Reason: a.Reason}, nil
			}
			return nil, nil
		},
	})
	return nil
}

// declareLifecycleEvents adds the module's event types to the definitions the sync sends, unless the
// application declared a code itself.
func (p *Platform) declareLifecycleEvents(app string) {
	have := map[string]bool{}
	for _, e := range p.catalog.eventTypes {
		have[e.Code] = true
	}
	for _, what := range clientlifecycle.EventNames() {
		code := clientlifecycle.EventType(app, what)
		if have[code] {
			continue
		}
		p.catalog.eventTypes = append(p.catalog.eventTypes, EventType{
			Code: code, Name: "Client " + strings.ReplaceAll(what, "-", " "),
			Description: "The client lifecycle of this application: " + what + ". The data names the client, its states, the offboarding and the runs by id; never a reason, a name or customer data.",
		})
	}
}

// deliveryGate is the client lifecycle's gate of the dispatch receivers: admit answers the result
// to give without running the handler, or nil to run it.
type deliveryGate struct {
	exempt func(endpoint, eventType string) bool
	admit  func(ctx context.Context, cx fw.Context) (DispatchResult, error)
}

func (r *Receivers) gateClients(g *deliveryGate) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.gate = g
}

func (r *Receivers) clientGate() *deliveryGate {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.gate
}
