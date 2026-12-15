package clientlifecycle

import (
	"context"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/trace"
)

// The codes of a refused request (contract section 8). The message names no reason: the reason is
// the platform's and may be about the customer.
const (
	CodeNotReady  = "CLIENT_NOT_READY"
	CodeSuspended = "CLIENT_SUSPENDED"
	CodeClosed    = "CLIENT_CLOSED"
	CodeNotServed = "CLIENT_NOT_SERVED"
)

// notReadyRetry is the Retry-After of a request for a client in ONBOARDING.
const notReadyRetry = 5 * time.Second

// refusal is a request refused at the gate: the standard envelope, and Retry-After for
// CLIENT_NOT_READY.
type refusal struct {
	status     int
	code       string
	message    string
	retryAfter time.Duration
}

func (e *refusal) Error() string              { return e.code }
func (e *refusal) Status() int                { return e.status }
func (e *refusal) Code() string               { return e.code }
func (e *refusal) Message() string            { return e.message }
func (e *refusal) Details() map[string]string { return nil }
func (e *refusal) RetryAfter() time.Duration  { return e.retryAfter }

var (
	_ httpfw.ServiceError = (*refusal)(nil)

	refusedNotReady = &refusal{
		status: http.StatusServiceUnavailable, code: CodeNotReady,
		message: "This client is being set up. Try again shortly.", retryAfter: notReadyRetry,
	}
	refusedSuspended = &refusal{status: http.StatusForbidden, code: CodeSuspended, message: "This client is not available."}
	refusedClosed    = &refusal{status: http.StatusForbidden, code: CodeClosed, message: "This client is closed."}
	refusedNotServed = &refusal{status: http.StatusForbidden, code: CodeNotServed, message: "This application does not serve this client."}
)

const maxCacheEntries = 10_000

// State answers a client's row, through a cache per client that lives client-lifecycle.cache-ttl;
// false when the registry has no row for the client.
func (r *Registry) State(ctx context.Context, client fw.ClientID) (Client, bool, error) {
	now := r.clock.Now()
	r.cacheMu.Lock()
	e, ok := r.cache[client]
	r.cacheMu.Unlock()
	if ok && now.Sub(e.at) < r.cacheTTL {
		return e.client, e.found, nil
	}
	c, _, found, err := readRow(ctx, r.db.Pool(), client, false)
	if err != nil {
		return Client{}, false, err
	}
	r.cacheMu.Lock()
	if len(r.cache) >= maxCacheEntries {
		for k, v := range r.cache {
			if now.Sub(v.at) >= r.cacheTTL {
				delete(r.cache, k)
			}
		}
		if len(r.cache) >= maxCacheEntries {
			clear(r.cache)
		}
	}
	r.cache[client] = cached{client: c, found: found, at: now}
	r.cacheMu.Unlock()
	return c, found, nil
}

// forget drops a client's cached row: this replica changed it.
func (r *Registry) forget(client fw.ClientID) {
	r.cacheMu.Lock()
	delete(r.cache, client)
	r.cacheMu.Unlock()
}

// Active lists the codes of the clients in state ACTIVE, in order of code: the one deliberate query
// that is not scoped to a client (core contract section 3a).
func (r *Registry) Active(ctx context.Context) ([]fw.ClientID, error) {
	rows, err := r.db.Pool().Query(ctx, selectActive)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []fw.ClientID
	for rows.Next() {
		var code string
		if err := rows.Scan(&code); err != nil {
			return nil, err
		}
		c, err := fw.ParseClientID(code)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// OnlyActive narrows a list the application found itself (the clients that have an overdue ticket)
// to those that are ACTIVE, keeping its order.
func (r *Registry) OnlyActive(ctx context.Context, clients []fw.ClientID) ([]fw.ClientID, error) {
	active, err := r.Active(ctx)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(slices.Clone(clients), func(c fw.ClientID) bool {
		_, found := slices.BinarySearchFunc(active, c, func(a, b fw.ClientID) int {
			switch {
			case a.String() < b.String():
				return -1
			case a.String() > b.String():
				return 1
			}
			return 0
		})
		return !found
	}), nil
}

// Each runs task for every ACTIVE client: [Registry.Active] followed by fw.EachClient. A scheduled
// job or a loop that uses it leaves out every client that is not ACTIVE without further code.
func Each[R any](ctx context.Context, r *Registry, log *slog.Logger, base fw.Context,
	task func(ctx context.Context, cx fw.Context) (R, error),
) ([]fw.ClientResult[R], error) {
	clients, err := r.Active(ctx)
	if err != nil {
		return nil, err
	}
	return fw.EachClient(ctx, log, base, clients, task), nil
}

// Check is the gate of a request (contract section 8), placed right after its Context is resolved
// (auth.Module.GateClients): nil when the client is served, else the refusal. openToHeld says the
// route is open to a client that is held (httpfw.OpenToHeldClients). A Context for the platform
// client is not gated; a platform operator passes for a held client.
func (r *Registry) Check(ctx context.Context, cx fw.Context, openToHeld bool) error {
	client := cx.Client()
	if client == fw.PlatformClient || client.IsZero() {
		return nil
	}
	c, found, err := r.State(ctx, client)
	if err != nil {
		return err
	}
	trace.SpanFromContext(ctx).SetAttr(trace.String("fw.client.state", stateName(c, found)))
	refuse := func(e *refusal) error {
		r.refused.With("http", e.code).Inc()
		return e
	}
	if !found {
		if r.recheck(ctx, cx, client) {
			return refuse(refusedNotReady)
		}
		return refuse(refusedNotServed)
	}
	if e := httpVerdict(c.State, cx.IsPlatformOperator(), openToHeld); e != nil {
		return refuse(e)
	}
	return nil
}

// httpVerdict is the gate of a request for a client that has a row: nil when it is served.
func httpVerdict(state State, operator, openToHeld bool) *refusal {
	switch state {
	case Active:
		return nil
	case Onboarding:
		return refusedNotReady
	case Suspended, Offboarding:
		if operator || openToHeld {
			return nil
		}
		return refusedSuspended
	case Purging, Purged:
	}
	return refusedClosed
}

// dispatchVerdict is the gate of a delivery for a client that has a row, and the code it counts.
func dispatchVerdict(state State, suspendedDefer time.Duration) (Admission, string) {
	switch state {
	case Active:
		return Admit{}, ""
	case Onboarding:
		return Hold{Delay: onboardingDefer}, CodeNotReady
	case Suspended, Offboarding:
		return Hold{Delay: suspendedDefer}, CodeSuspended
	case Purging, Purged:
	}
	return Drop{}, CodeClosed
}

func stateName(c Client, found bool) string {
	if !found {
		return "NONE"
	}
	return string(c.State)
}

// Admission is what the gate of a dispatch delivery decides: [Admit], [Hold], [Drop] or [Refuse].
type Admission interface{ admission() }

// Admit runs the delivery.
type Admit struct{}

// Hold defers the delivery: it is delivered again after Delay.
type Hold struct{ Delay time.Duration }

// Drop acknowledges the delivery without running it: the client is closed.
type Drop struct{}

// Refuse rejects the delivery for good: the platform says the client is not served.
type Refuse struct{ Reason string }

func (Admit) admission()  {}
func (Hold) admission()   {}
func (Drop) admission()   {}
func (Refuse) admission() {}

// The delays the gate of a delivery answers.
const (
	onboardingDefer = 30 * time.Second
	unknownDefer    = time.Minute
)

// Admit is the gate of a dispatch delivery (contract section 8), placed by the receiver after the
// signature check and before the handler. The module's own endpoint and its own long-run kinds are
// not gated (the FlowCatalyst module does not ask for them); nor is a delivery for no client.
func (r *Registry) Admit(ctx context.Context, cx fw.Context) (Admission, error) {
	client := cx.Client()
	if client == fw.PlatformClient || client.IsZero() {
		return Admit{}, nil
	}
	c, found, err := r.State(ctx, client)
	if err != nil {
		return nil, err
	}
	trace.SpanFromContext(ctx).SetAttr(trace.String("fw.client.state", stateName(c, found)))
	held := func(code string, a Admission) (Admission, error) {
		r.refused.With("dispatch", code).Inc()
		return a, nil
	}
	if !found {
		served, asked := r.recheckAsked(ctx, cx, client)
		switch {
		case served:
			return held(CodeNotReady, Hold{Delay: onboardingDefer})
		case asked:
			return held(CodeNotServed, Refuse{Reason: "the application does not serve this client"})
		}
		return held(CodeNotServed, Hold{Delay: unknownDefer})
	}
	a, code := dispatchVerdict(c.State, r.suspendedDefer)
	if code == "" {
		return a, nil
	}
	return held(code, a)
}

// recheck asks the platform about a client that has no row, at most once per
// client-lifecycle.unknown-recheck per client, in case its announcement was lost (contract section
// 7). It reports whether the client is now being onboarded.
func (r *Registry) recheck(ctx context.Context, cx fw.Context, client fw.ClientID) bool {
	served, _ := r.recheckAsked(ctx, cx, client)
	return served
}

// recheckAsked is recheck that also says whether the platform was asked and answered.
func (r *Registry) recheckAsked(ctx context.Context, cx fw.Context, client fw.ClientID) (served, asked bool) {
	source, _, _ := r.platform()
	if source == nil {
		return false, false
	}
	now := r.clock.Now()
	r.cacheMu.Lock()
	last, seen := r.asked[client]
	if seen && now.Sub(last) < r.unknownRecheck {
		r.cacheMu.Unlock()
		return false, false
	}
	if len(r.asked) >= maxCacheEntries {
		for k, v := range r.asked {
			if now.Sub(v) >= r.unknownRecheck {
				delete(r.asked, k)
			}
		}
		if len(r.asked) >= maxCacheEntries {
			clear(r.asked)
		}
	}
	r.asked[client] = now
	r.cacheMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	// the platform reads one client by its platform id, which a client with no row does not have
	// here: the listing is read and the client found in it by its code
	list, err := source.List(ctx)
	if err != nil {
		r.log.WarnContext(ctx, "client lifecycle: the platform could not be asked about a client with no row", "client", client.String(), "error_type", errorType(err))
		return false, false
	}
	for _, a := range list {
		if a.Client != client {
			continue
		}
		if _, err := r.apply(ctx, cx, client, a, true, "recheck"); err != nil {
			r.log.WarnContext(ctx, "client lifecycle: a client found by the recheck could not be applied", "client", client.String(), "error_type", errorType(err))
			return false, true
		}
		row, found, err := r.State(ctx, client)
		return err == nil && found && (row.State == Onboarding || row.State == Active), true
	}
	return false, true
}
