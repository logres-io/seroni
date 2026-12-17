package fw

import (
	"errors"
	"log/slog"
	"slices"
	"strings"
)

// Context says who is acting, for which client, and which request or message the work belongs to
// (core contract section 3). It is a value passed explicitly as a parameter beside the standard
// context.Context (by convention named cx), never stored in a context.Context or a package
// variable. Every Context has a client and a correlation id; the zero Context has neither and is
// refused by every framework API.
type Context struct {
	client      ClientID
	principal   PrincipalID
	kind        PrincipalKind
	application ApplicationCode
	correlation CorrelationID
	causation   CausationID
	execution   ExecutionID
	permissions []Permission
	actor       Actor
	subjectName string
	tier        string
}

// Actor is the operator behind a Context whose principal is someone else: a supervisor, or a
// platform user, signed in as a field worker (sessions-and-login contract section 15.5). The
// principal stays the subject (the worker); the actor is who actually did the work. Type is
// "field_worker" or "principal".
type Actor struct {
	ID, Type, Name string
}

// PlatformClient is the client of a Context that acts for no particular client: a receiver run
// whose delivery named none, every scheduled-job firing, a request whose principal has no client.
// It cannot equal a platform client identifier. auth.PlatformClient and
// logres.PlatformClientID are this value.
var PlatformClient = MustClientID("_platform")

// ErrZeroContext is returned when a framework API is given the zero Context.
var ErrZeroContext = errors.New("fw: the zero Context has no client")

// NewContext returns a Context for a client and a correlation id, both required.
func NewContext(client ClientID, correlation CorrelationID) (Context, error) {
	if client.IsZero() {
		return Context{}, errors.New("fw: a Context needs a client")
	}
	if correlation.IsZero() {
		return Context{}, errors.New("fw: a Context needs a correlation id")
	}
	return Context{client: client, correlation: correlation}, nil
}

// ContextFor returns a Context for a client with a new random correlation id, as the Java
// framework's Context.of does. It panics on the zero client (a programming error).
func ContextFor(client ClientID) Context {
	cx, err := NewContext(client, NewCorrelationID())
	if err != nil {
		panic(err)
	}
	return cx
}

// ServiceContextFor returns the Context of work a service does for a client on its own account,
// with no platform principal behind it (an inbound provider webhook, matched to its client by the
// provider's reference): principal p of kind [PrincipalService], a new random correlation id, no
// permissions. A use case it runs authorizes with usecase.RequireService. It panics on the zero
// ClientID or the zero PrincipalID (a programming error).
func ServiceContextFor(client ClientID, p PrincipalID) Context {
	return ContextFor(client).WithPrincipalOfKind(p, PrincipalService)
}

// IsZero reports whether cx is the zero Context.
func (cx Context) IsZero() bool { return cx.client.IsZero() }

// Client returns the client; never the zero value for a Context made by this package.
func (cx Context) Client() ClientID { return cx.client }

// Correlation returns the correlation id.
func (cx Context) Correlation() CorrelationID { return cx.correlation }

// Principal returns the acting principal, if any.
func (cx Context) Principal() (PrincipalID, bool) { return cx.principal, !cx.principal.IsZero() }

// Application returns the application code, if any.
func (cx Context) Application() (ApplicationCode, bool) {
	return cx.application, !cx.application.IsZero()
}

// Causation returns the id of what caused this work, if any.
func (cx Context) Causation() (CausationID, bool) { return cx.causation, !cx.causation.IsZero() }

// Execution returns the id of the job or run this work belongs to, if any.
func (cx Context) Execution() (ExecutionID, bool) { return cx.execution, !cx.execution.IsZero() }

// Actor returns who is acting as the principal, when someone is (an impersonated field request).
func (cx Context) Actor() (Actor, bool) { return cx.actor, cx.actor.ID != "" }

// SubjectName returns the display name of the principal (the subject), when the auth layer knew it:
// a field worker's name from its token, a user's when the token carries one. It is for showing and
// recording who did something ("collected by Dee"); it identifies nobody (use Principal) and grants
// nothing. [Context.Actor] stays the operator acting as the principal.
func (cx Context) SubjectName() (string, bool) { return cx.subjectName, cx.subjectName != "" }

const (
	// TierAnchor is the tier of a platform operator: the principal's token said ANCHOR.
	TierAnchor = "ANCHOR"
	// TierPartner is the tier of a partner principal with access to a granted set of clients.
	TierPartner = "PARTNER"
	// TierClient is the tier of a client principal scoped to one tenant.
	TierClient = "CLIENT"
)

// Tier returns the principal's tier (ANCHOR, PARTNER or CLIENT) as its token said, when the auth
// layer knew it. It is for gates that are about who the principal is, not what it may do (the admin
// area's operators-only sections); it grants nothing.
func (cx Context) Tier() (string, bool) { return cx.tier, cx.tier != "" }

// IsPlatformOperator reports whether the principal is a platform operator: its tier is ANCHOR. A
// PARTNER, a CLIENT and a Context with no tier are not.
func (cx Context) IsPlatformOperator() bool { return cx.tier == TierAnchor }

// WithTier returns a copy recording the principal's tier (set it after the principal: a new
// principal drops it). A blank tier is ignored (leaving cx unchanged) so callers passing optional
// runtime claims do not crash. It panics on the zero Context or when no principal is set.
func (cx Context) WithTier(tier string) Context {
	if cx.IsZero() {
		panic("fw: Context.WithTier on the zero Context")
	}
	if cx.principal.IsZero() {
		panic("fw: Context.WithTier requires a principal")
	}
	if strings.TrimSpace(tier) == "" {
		return cx
	}
	cx.tier = tier
	return cx
}

// Permissions returns a copy of the permissions the principal holds.
func (cx Context) Permissions() []Permission { return slices.Clone(cx.permissions) }

// PrincipalKind is what kind of principal is acting (core contract section 3): a person or a
// service account, the platform's type claim. It is not written to the outbox; it is for
// Authorize and logs.
type PrincipalKind int

const (
	// PrincipalUser is a person.
	PrincipalUser PrincipalKind = iota + 1
	// PrincipalService is a service account (the FlowCatalyst receivers run as one).
	PrincipalService
	// PrincipalFieldWorker is a field worker: someone who signed in to the platform's field plane
	// (worker code and PIN on an enrolled device, principal id fwu_...). Only the request resolver
	// sets it, from a field access token (sessions-and-login contract section 15).
	PrincipalFieldWorker
)

// String returns USER, SERVICE or FIELD_WORKER.
func (k PrincipalKind) String() string {
	switch k {
	case PrincipalUser:
		return "USER"
	case PrincipalService:
		return "SERVICE"
	case PrincipalFieldWorker:
		return "FIELD_WORKER"
	}
	return ""
}

// ForClient returns a copy for another client that keeps everything else: principal, kind,
// application, correlation, causation and execution ids and permissions (core contract section
// 3a). It does not check that the principal may act for that client; that is the use case's
// Authorize, as for any caller. The receiver is unchanged. It panics on the zero ClientID or on
// the zero Context.
func (cx Context) ForClient(c ClientID) Context {
	if c.IsZero() {
		panic("fw: Context.ForClient with the zero ClientID")
	}
	if cx.IsZero() {
		panic("fw: Context.ForClient on the zero Context")
	}
	cx.client = c
	cx.permissions = slices.Clone(cx.permissions)
	return cx
}

// WithPrincipal returns a copy with the principal set and its kind unknown (cleared, so a kind
// never describes another principal than the one it came with). It panics on the zero Context or
// the zero PrincipalID.
func (cx Context) WithPrincipal(p PrincipalID) Context {
	if cx.IsZero() {
		panic("fw: Context.WithPrincipal on the zero Context")
	}
	if p.IsZero() {
		panic("fw: Context.WithPrincipal with the zero PrincipalID")
	}
	cx.principal = p
	cx.kind = 0
	cx.actor = Actor{}  // an actor acts as one principal: a new principal drops it
	cx.subjectName = "" // and so does the name, which described the old one
	cx.tier = ""        // and the tier
	return cx
}

// WithPrincipalOfKind returns a copy with the principal and its kind set. It panics on the zero
// Context, the zero PrincipalID, or an unknown kind.
func (cx Context) WithPrincipalOfKind(p PrincipalID, k PrincipalKind) Context {
	if k != PrincipalUser && k != PrincipalService && k != PrincipalFieldWorker {
		panic("fw: Context.WithPrincipalOfKind with an unknown PrincipalKind")
	}
	cx = cx.WithPrincipal(p)
	cx.kind = k
	return cx
}

// PrincipalKind returns the principal's kind, when it is known.
func (cx Context) PrincipalKind() (PrincipalKind, bool) { return cx.kind, cx.kind != 0 }

// WithActor returns a copy recording who is acting as the principal. The principal is unchanged.
// A blank actor id is ignored (leaving cx unchanged). It panics on the zero Context or when no
// principal is set.
func (cx Context) WithActor(a Actor) Context {
	if cx.IsZero() {
		panic("fw: Context.WithActor on the zero Context")
	}
	if cx.principal.IsZero() {
		panic("fw: Context.WithActor requires a principal")
	}
	if strings.TrimSpace(a.ID) == "" {
		return cx
	}
	cx.actor = a
	return cx
}

// WithSubjectName returns a copy recording the principal's display name (set it after the
// principal: a new principal drops it). A blank name is ignored (leaving cx unchanged) so callers
// passing optional runtime claims do not crash. It panics on the zero Context or when no principal
// is set.
func (cx Context) WithSubjectName(name string) Context {
	if cx.IsZero() {
		panic("fw: Context.WithSubjectName on the zero Context")
	}
	if cx.principal.IsZero() {
		panic("fw: Context.WithSubjectName requires a principal")
	}
	if strings.TrimSpace(name) == "" {
		return cx
	}
	cx.subjectName = name
	return cx
}

// WithApplication returns a copy with the application set. It panics on the zero Context or zero value.
func (cx Context) WithApplication(a ApplicationCode) Context {
	if cx.IsZero() {
		panic("fw: Context.WithApplication on the zero Context")
	}
	if a.IsZero() {
		panic("fw: Context.WithApplication with the zero ApplicationCode")
	}
	cx.application = a
	return cx
}

// WithCorrelation returns a copy with another correlation id. It panics on the zero Context or zero value.
func (cx Context) WithCorrelation(c CorrelationID) Context {
	if cx.IsZero() {
		panic("fw: Context.WithCorrelation on the zero Context")
	}
	if c.IsZero() {
		panic("fw: Context.WithCorrelation with the zero CorrelationID")
	}
	cx.correlation = c
	return cx
}

// WithCausation returns a copy with the causation id set. It panics on the zero Context or zero value.
func (cx Context) WithCausation(c CausationID) Context {
	if cx.IsZero() {
		panic("fw: Context.WithCausation on the zero Context")
	}
	if c.IsZero() {
		panic("fw: Context.WithCausation with the zero CausationID")
	}
	cx.causation = c
	return cx
}

// WithExecution returns a copy with the execution id set. It panics on the zero Context or zero value.
func (cx Context) WithExecution(e ExecutionID) Context {
	if cx.IsZero() {
		panic("fw: Context.WithExecution on the zero Context")
	}
	if e.IsZero() {
		panic("fw: Context.WithExecution with the zero ExecutionID")
	}
	cx.execution = e
	return cx
}

// WithPermissions returns a copy holding exactly these permissions (duplicates removed). It
// panics on the zero Context or a zero Permission.
func (cx Context) WithPermissions(ps ...Permission) Context {
	if cx.IsZero() {
		panic("fw: Context.WithPermissions on the zero Context")
	}
	out := make([]Permission, 0, len(ps))
	for _, p := range ps {
		if p.IsZero() {
			panic("fw: Context.WithPermissions with the zero Permission")
		}
		if !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	cx.permissions = out
	return cx
}

// HasPermission reports whether some held permission matches the required one: both have the
// same number of ':'-separated segments and each held segment is '*' or equal to the required
// segment (the platform's rule). The zero Permission never matches.
func (cx Context) HasPermission(required Permission) bool {
	if required.IsZero() {
		return false
	}
	wanted := strings.Split(required.v, ":")
	for _, held := range cx.permissions {
		if permissionMatches(strings.Split(held.v, ":"), wanted) {
			return true
		}
	}
	return false
}

func permissionMatches(held, wanted []string) bool {
	if len(held) != len(wanted) {
		return false
	}
	for i := range held {
		if held[i] != "*" && held[i] != wanted[i] {
			return false
		}
	}
	return true
}

// LogAttrs returns the Context's fields as slog attributes: client, correlation id, and the
// principal, application, causation and execution ids when present.
func (cx Context) LogAttrs() []slog.Attr {
	attrs := []slog.Attr{
		slog.String("client", cx.client.v),
		slog.String("correlation_id", cx.correlation.v),
	}
	if !cx.principal.IsZero() {
		attrs = append(attrs, slog.String("principal", cx.principal.v))
	}
	if cx.kind != 0 {
		attrs = append(attrs, slog.String("principal_kind", cx.kind.String()))
	}
	if cx.actor.ID != "" {
		attrs = append(attrs, slog.String("actor", cx.actor.ID), slog.String("actor_type", cx.actor.Type))
	}
	if !cx.application.IsZero() {
		attrs = append(attrs, slog.String("application", cx.application.v))
	}
	if !cx.causation.IsZero() {
		attrs = append(attrs, slog.String("causation_id", cx.causation.v))
	}
	if !cx.execution.IsZero() {
		attrs = append(attrs, slog.String("execution_id", cx.execution.v))
	}
	return attrs
}
