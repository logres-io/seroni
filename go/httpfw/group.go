package httpfw

import (
	"net/http"
	"slices"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw/openapi"
)

// Group is a set of typed operations that share a path prefix and defaults: a bounded context
// ("/api/orders") or an aggregate inside one ("/api/orders/{orderId}"). It is a value: every
// method returns a new Group and leaves the receiver as it was, so a nested group never changes
// when its parent is extended later.
//
//	var (
//		Orders = httpfw.NewGroup("/api/orders").Tag("orders").Permission(Read).
//			ErrorSpec(StaleAggregate)
//		Order = Orders.Group("/{orderId}").Path(orderID).ErrorSpec(OrderNotFound)
//	)
//
//	CancelOrderOp = httpfw.Post[CancelOrderBody, OrderView](Order.At("/cancel"), cancelRules).
//		ID("cancelOrder").Permission(Manage).Build()
//
// An operation declared at [Group.At] takes the group's defaults when it is built:
//
//   - its pattern is the group's prefix followed by the suffix given to At;
//   - the group's tags come before its own, and its path parameters are added to its own;
//   - the group's permission applies when the operation sets none of its own;
//   - OperatorsOnly on the group cannot be undone by an operation;
//   - the group's errors are documented, and an operation's error with the same status and
//     code replaces the group's;
//   - the group's route options ([Group.With]) are applied when the operation is bound with
//     [Handle], before the options given there.
//
// The operation is still one value with one fixed path: the prefix is resolved when it is
// built, never when it is bound, so the openapi and routes commands, MCP tools and tests see the
// same path the router serves. A group registers nothing: its operations reach the server only
// through [Declared.Operations] and [Routes.Bind], like any other.
type Group struct{ d *groupDesc }

type groupDesc struct {
	prefix        string
	tags          []string
	path          []paramSpec
	permission    fw.Permission
	operatorsOnly bool
	errors        []openapi.DeclaredError
	opts          []RouteOption
	problems      []string
}

// NewGroup returns a group whose operations' patterns start with prefix: literal or {name}
// segments, "/api/orders". A prefix that is not "/"-led, or that ends with "/", is a problem of
// every operation in the group, reported at start-up.
func NewGroup(prefix string) Group {
	d := &groupDesc{prefix: prefix}
	d.problems = prefixProblems(prefix)
	return Group{d: d}
}

// Group returns a group nested inside g: its prefix is g's followed by prefix, and it starts with
// every default of g.
func (g Group) Group(prefix string) Group {
	d := g.copy()
	d.prefix += prefix
	d.problems = append(d.problems, prefixProblems(prefix)...)
	return Group{d: d}
}

// Tag adds tags: [a-z][a-z0-9-]*.
func (g Group) Tag(tags ...string) Group {
	d := g.copy()
	d.tags = append(d.tags, tags...)
	return Group{d: d}
}

// Path declares path parameters of the prefix ({orderId}); the group's operations need not
// declare them again.
func (g Group) Path(params ...PathDecl) Group {
	d := g.copy()
	for _, p := range params {
		d.path = append(d.path, p.pathSpec())
	}
	return Group{d: d}
}

// Permission sets the permission of every operation in the group that sets none of its own (see
// [Builder.Permission]). The routes command lists each operation's effective permission.
func (g Group) Permission(p fw.Permission) Group {
	d := g.copy()
	d.permission = p
	return Group{d: d}
}

// OperatorsOnly restricts every operation in the group to platform operators (see
// [Builder.OperatorsOnly]); an operation cannot lift it.
func (g Group) OperatorsOnly() Group {
	d := g.copy()
	d.operatorsOnly = true
	return Group{d: d}
}

// Error documents an expected failure of every operation in the group.
func (g Group) Error(status int, code, message string) Group {
	d := g.copy()
	d.errors = append(d.errors, openapi.DeclaredError{Status: status, Code: code, Message: message})
	return Group{d: d}
}

// ErrorSpec documents an expected failure of every operation in the group from a shared
// [DocumentedError].
func (g Group) ErrorSpec(spec DocumentedError) Group {
	if spec == nil {
		return g
	}
	status, code, summary := spec.ErrorSpec()
	return g.Error(status, code, summary)
}

// With adds route options (middleware, a rate limit, [MaxBody], [AcceptForms],
// [OpenToHeldClients]) applied to every operation in the group when it is bound with [Handle],
// before the options given there.
func (g Group) With(opts ...RouteOption) Group {
	d := g.copy()
	d.opts = append(d.opts, opts...)
	return Group{d: d}
}

// Prefix returns the group's path prefix, "/api/orders/{orderId}".
func (g Group) Prefix() string {
	if g.d == nil {
		return ""
	}
	return g.d.prefix
}

// At returns the place of an operation in the group, to give to [Get], [Post] and the others in
// place of a pattern: suffix follows the prefix ("/cancel"), and "" is the prefix itself.
func (g Group) At(suffix string) Route { return Route{group: g, suffix: suffix} }

func (g Group) copy() *groupDesc {
	if g.d == nil {
		return &groupDesc{}
	}
	d := *g.d
	d.tags, d.path = slices.Clone(d.tags), slices.Clone(d.path)
	d.errors, d.opts = slices.Clone(d.errors), slices.Clone(d.opts)
	d.problems = slices.Clone(d.problems)
	return &d
}

// Route is an operation's place in a [Group], from [Group.At].
type Route struct {
	group  Group
	suffix string
}

// Pattern is what an operation's path is given as: a pattern string ("/api/orders/{orderId}") or
// a [Route] in a [Group] (Order.At("/cancel")).
type Pattern interface{ string | Route }

func prefixProblems(prefix string) []string {
	switch {
	case prefix == "":
		return nil
	case !strings.HasPrefix(prefix, "/"):
		return []string{"group prefix '" + prefix + "' must start with /"}
	case strings.HasSuffix(prefix, "/"):
		return []string{"group prefix '" + prefix + "' must not end with /"}
	}
	return nil
}

// resolve turns what an operation was given into its pattern and its group ("" and nil for a
// plain pattern).
func resolve[P Pattern](p P) (string, *groupDesc) {
	switch v := any(p).(type) {
	case Route:
		d := v.group.d
		if d == nil {
			d = &groupDesc{}
		}
		return d.prefix + v.suffix, d
	case string:
		return v, nil
	}
	return "", nil
}

// applyGroup gives an operation's descriptor its group's defaults (see [Group]).
func applyGroup(d *opDesc, g *groupDesc, suffix string) {
	if g == nil {
		return
	}
	d.group = g.prefix
	d.groupOpts = slices.Clone(g.opts)
	if suffix != "" && !strings.HasPrefix(suffix, "/") {
		d.problems = append(d.problems, "the suffix '"+suffix+"' given to At must be empty or start with /")
	}
	d.problems = append(d.problems, g.problems...)
	tags := slices.Clone(g.tags)
	for _, t := range d.tags {
		if !slices.Contains(tags, t) {
			tags = append(tags, t)
		}
	}
	d.tags = tags
	d.path = append(slices.Clone(g.path), d.path...)
	if d.permission == (fw.Permission{}) && g.permission != (fw.Permission{}) {
		if isWrite(d.method) {
			// A write never takes the group's permission: a group's is the read one, and a write
			// that forgot its own would be open to everyone who may read (contract 14.4).
			d.problems = append(d.problems, d.method+" "+g.prefix+suffix+
				" is a write in a group with the permission "+g.permission.String()+
				", and a write states its own: add .Permission(...) to it")
		} else {
			d.permission = g.permission
		}
	}
	d.operatorsOnly = d.operatorsOnly || g.operatorsOnly
	var errs []openapi.DeclaredError
	for _, ge := range g.errors {
		if !slices.ContainsFunc(d.errors, func(e openapi.DeclaredError) bool {
			return e.Status == ge.Status && e.Code == ge.Code
		}) {
			errs = append(errs, ge)
		}
	}
	d.errors = append(errs, d.errors...)
}

// isWrite reports whether the method changes state: POST, PUT, PATCH or DELETE.
func isWrite(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	return false
}
