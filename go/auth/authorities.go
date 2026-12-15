package auth

import (
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// PlatformClient is "no particular client": [fw.PlatformClient], the same value as the receivers'
// platform client.
var PlatformClient = fw.PlatformClient

// PermissionMapper turns a principal into the permissions its Context carries (contract section
// 7.3). Behaviour in code: the platform's id_token carries roles, not permissions, and only the
// application knows what its roles mean. It is called on every authenticated request, so a change
// of mapping takes effect at once.
//
//	auth.ScopesMapper().And(auth.ByRole(map[string][]string{
//		"ingestor:operator": {"ingestor:ingestion:manage"},
//	}))
type PermissionMapper func(Principal) []string

// ScopesMapper is the default: the scope of a bearer access token. A browser session gets none.
func ScopesMapper() PermissionMapper {
	return func(p Principal) []string { return slices.Clone(p.Scopes) }
}

// NoPermissions grants nothing.
func NoPermissions() PermissionMapper { return func(Principal) []string { return nil } }

// RoleDefinition is one role's name (without the "<application>:" prefix, as declared for platform
// sync) and the permission codes it grants. flowcatalyst.Role implements it, so a single role list
// can drive both platform definition sync and request permission mapping.
type RoleDefinition interface {
	RoleName() string
	RolePermissions() []string
}

// ByRoleDefinitions builds a [PermissionMapper] from an application's role definitions, prefixing
// each role name with "<app>:" (as the platform sends it in tokens). A role name that already
// carries that prefix is kept as-is.
func ByRoleDefinitions[R RoleDefinition](app fw.ApplicationCode, roles ...R) PermissionMapper {
	prefix := app.String() + ":"
	table := make(map[string][]string, len(roles))
	for _, r := range roles {
		name := r.RoleName()
		if !strings.HasPrefix(name, prefix) {
			name = prefix + name
		}
		table[name] = slices.Clone(r.RolePermissions())
	}
	return ByRole(table)
}

// ByRole is a table from role name ("<application>:<role>", as the platform sends it) to
// permissions. The table is copied.
func ByRole(table map[string][]string) PermissionMapper {
	frozen := make(map[string][]string, len(table))
	for role, perms := range table {
		frozen[role] = slices.Clone(perms)
	}
	return func(p Principal) []string {
		var out []string
		for _, role := range p.Roles {
			for _, perm := range frozen[role] {
				if !slices.Contains(out, perm) {
					out = append(out, perm)
				}
			}
		}
		return out
	}
}

// And is the union with another mapping.
func (m PermissionMapper) And(other PermissionMapper) PermissionMapper {
	return func(p Principal) []string {
		out := m(p)
		for _, perm := range other(p) {
			if !slices.Contains(out, perm) {
				out = append(out, perm)
			}
		}
		return out
	}
}

// ClientSelector chooses the client a request acts for (contract section 7.3). Whatever it
// returns, the framework then checks that the principal may act for it (Principal.MayActFor),
// unless it is [PlatformClient], and answers 403 CLIENT_NOT_PERMITTED otherwise. A fw.ClientID
// holds the client's identifier (its code), not its platform id. An error becomes a 500.
type ClientSelector func(p Principal, r *http.Request) (fw.ClientID, error)

var clientIdentifier = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}$`)

// HomeClient is the default selection: the home client's identifier when the token names it;
// else, when Clients holds exactly one entry of the form "<id>:<identifier>", that identifier (a
// client service token: access tokens carry no home client); else [PlatformClient].
func HomeClient() ClientSelector {
	return func(p Principal, _ *http.Request) (fw.ClientID, error) {
		identifier, ok := p.HomeClientIdentifier()
		if !ok && len(p.Clients) == 1 {
			if _, after, found := cutColon(p.Clients[0]); found && after != "" {
				identifier, ok = after, true
			}
		}
		if ok && clientIdentifier.MatchString(identifier) {
			return fw.ParseClientID(identifier)
		}
		return PlatformClient, nil
	}
}

// cutColon splits at the first colon; the colon must not be the first character.
func cutColon(s string) (before, after string, found bool) {
	for i := 1; i < len(s); i++ {
		if s[i] == ':' {
			return s[:i], s[i+1:], true
		}
	}
	return s, "", false
}

// Source says how a request was authenticated.
type Source int

const (
	// SourceSession is the session cookie.
	SourceSession Source = iota + 1
	// SourceBearer is an Authorization: Bearer platform access token.
	SourceBearer
	// SourceField is an Authorization: DPoP field access token with its proof (contract section 15).
	SourceField
)

// String returns SESSION, BEARER or FIELD.
func (s Source) String() string {
	switch s {
	case SourceSession:
		return "SESSION"
	case SourceBearer:
		return "BEARER"
	case SourceField:
		return "FIELD"
	}
	return ""
}

// Authenticated is who a request is authenticated as. Read it with [Current].
type Authenticated struct {
	// Principal is the principal.
	Principal Principal
	// Client is the client the Context carries.
	Client fw.ClientID
	// Permissions is what the application's mapping granted.
	Permissions []string
	// Source is a browser session, a bearer token or a field token.
	Source Source
	// Field is the field worker and device, set when Source is [SourceField]; nil otherwise. A field
	// worker's Principal has an id, the FIELD_WORKER kind and a name; its roles, applications, clients
	// and tier are empty.
	Field *FieldPrincipal
	// ExpiresAt is when the session or token stops being valid.
	ExpiresAt time.Time
	// IdleExpiresAt is, for a session, when it expires without activity; zero for a bearer token.
	IdleExpiresAt time.Time
	// AuthTime is when the person signed in at the platform, for a session; zero for a bearer token.
	AuthTime time.Time
}

// authorities is client selection, permission mapping and the Context (contract section 7.3).
type authorities struct {
	permissions PermissionMapper
	clients     ClientSelector
	application fw.ApplicationCode // zero for none
	logger      interface{ Warn(msg string, args ...any) }
}

func (a *authorities) authenticate(p Principal, r *http.Request, src Source, expiresAt, idleExpiresAt, authTime time.Time) (Authenticated, error) {
	client, err := a.clients(p, r)
	if err != nil {
		return Authenticated{}, err
	}
	if client.IsZero() {
		return Authenticated{}, errNoClient
	}
	if client != PlatformClient && !p.MayActFor(client.String()) {
		return Authenticated{}, httpfw.Forbidden("CLIENT_NOT_PERMITTED", "the principal may not act for this client")
	}
	return Authenticated{
		Principal: p, Client: client, Permissions: slices.Clone(a.permissions(p)), Source: src,
		ExpiresAt: expiresAt, IdleExpiresAt: idleExpiresAt, AuthTime: authTime,
	}, nil
}

// context builds the fw.Context of an authenticated request. A permission string fw cannot hold
// (a blank one, or one with an empty segment) is left out and logged: one bad scope on a token
// must not make every request of that token a 500.
func (a *authorities) context(au Authenticated, r *http.Request) (fw.Context, error) {
	id, err := fw.ParsePrincipalID(au.Principal.ID)
	if err != nil {
		return fw.Context{}, err
	}
	cx := fw.ContextFor(au.Client).WithPrincipalOfKind(id, au.Principal.Kind).WithCorrelation(httpfw.CorrelationID(r))
	if name := strings.TrimSpace(au.Principal.Name); name != "" { // the subject's own name (a field worker's from its token)
		cx = cx.WithSubjectName(name)
	}
	if au.Field != nil && au.Field.Actor != nil { // the worker is the subject, the actor the operator
		cx = cx.WithActor(fw.Actor{ID: au.Field.Actor.ID, Type: au.Field.Actor.Type, Name: au.Field.Actor.Name})
	}
	if tier := strings.TrimSpace(au.Principal.Tier); tier != "" { // ANCHOR, PARTNER or CLIENT: operators-only gates read it
		cx = cx.WithTier(tier)
	}
	application := a.application
	if au.Field != nil { // the application is the token's audience
		if code, err := fw.ParseApplicationCode(au.Field.AppCode); err == nil {
			application = code
		}
	}
	if !application.IsZero() {
		cx = cx.WithApplication(application)
	}
	perms := make([]fw.Permission, 0, len(au.Permissions))
	for _, s := range au.Permissions {
		p, err := fw.ParsePermission(s)
		if err != nil {
			if a.logger != nil {
				a.logger.Warn("a permission the mapping granted is not usable and was left out", "permission_length", len(s))
			}
			continue
		}
		perms = append(perms, p)
	}
	return cx.WithPermissions(perms...), nil
}

var errNoClient = httpfw.NewError(http.StatusInternalServerError, "INTERNAL", "internal error")

// fieldAuthenticated is who a verified field token and proof describe (contract section 15.5). The
// client is the token's client_identifier, held against the client the application's selector
// chose ([authorities.checkFieldClient]) before the worker's permissions are looked up.
func (a *authorities) fieldAuthenticated(r *http.Request, f FieldPrincipal, resolve FieldPermissionResolver, log *slog.Logger) (Authenticated, error) {
	client, err := fw.ParseClientID(f.ClientIdentifier)
	if err != nil {
		return Authenticated{}, errNoClient
	}
	principal := Principal{
		ID: f.WorkerID, Kind: fw.PrincipalFieldWorker, Name: f.Name,
		Clients: []string{}, Applications: []string{}, Roles: []string{}, Scopes: []string{},
	}
	if err := a.checkFieldClient(principal, client, r); err != nil {
		return Authenticated{}, err
	}
	granted, err := resolve(r.Context(), f)
	if err != nil { // not "no permissions": the device retries
		log.WarnContext(r.Context(), "a field worker's permissions could not be found", "worker", f.WorkerID, "error", err)
		return Authenticated{}, httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", "tokens cannot be checked right now; try again")
	}
	return Authenticated{
		Principal: principal,
		Client:    client, Permissions: slices.Clone(granted), Source: SourceField, Field: &f,
		ExpiresAt: f.ExpiresAt, AuthTime: f.AuthTime,
	}, nil
}

// checkFieldClient holds a field worker's client against the application's client selection
// (contract section 15.5, amended 2026-11-07): the selector runs with the worker's Principal (kind
// FIELD_WORKER, no clients), and a client it names other than the platform client and the token's
// own is refused with 403 CLIENT_NOT_PERMITTED, the answer a user of another client gets. So a
// path that names client X refuses a worker of client Y. The token's client stays the Context's.
func (a *authorities) checkFieldClient(p Principal, own fw.ClientID, r *http.Request) error {
	selected, err := a.clients(p, r)
	if err != nil {
		return err
	}
	if selected.IsZero() {
		return errNoClient
	}
	if selected != PlatformClient && selected != own {
		return httpfw.Forbidden("CLIENT_NOT_PERMITTED", "the principal may not act for this client")
	}
	return nil
}

// RequireSource is route middleware that answers 403 FORBIDDEN unless the request was
// authenticated by one of the sources: a route that must be field-only, or never field, says so
// here (contract section 15.5). Use it on a route that requires a context.
//
//	rt.HandleContext("POST /api/gate/open", open, httpfw.With(auth.RequireSource(auth.SourceField)))
func RequireSource(sources ...Source) httpfw.Middleware {
	allowed := slices.Clone(sources)
	return func(next httpfw.HandlerFunc) httpfw.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) error {
			if a, ok := Current(r); !ok || !slices.Contains(allowed, a.Source) {
				return httpfw.Forbidden("FORBIDDEN", "this route does not accept this kind of sign-in")
			}
			return next(w, r)
		}
	}
}
