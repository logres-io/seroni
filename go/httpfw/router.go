package httpfw

import (
	"slices"
	"strings"
)

// compiled is a route ready to run.
type compiled struct {
	pattern         routePattern
	registrant      string
	requiresContext bool
	acceptForms     bool
	openToHeld      bool              // OpenToHeldClients: a client that is held may still call it
	resource        *ResourceAudience // ForResource: resolved by ResourceResolver.ResolveResource
	maxBody         int64             // the route's body limit (MaxBody, else http.max-body-bytes)
	handler         HandlerFunc
}

// router is a trie of path segments. Literals beat parameters at the same position, the first
// difference deciding (so /orders/new beats /orders/{id}). Unlike ServeMux it never refuses two
// patterns that overlap with neither more specific, never redirects and never cleans a path
// (HTTP contract section 2).
type router struct{ root *node }

type node struct {
	literals map[string]*node
	param    *node
	routes   map[string]*compiled
}

func newNode() *node { return &node{literals: map[string]*node{}, routes: map[string]*compiled{}} }

func newRouter() *router { return &router{root: newNode()} }

func (rt *router) add(c *compiled) {
	n := rt.root
	for i, seg := range c.pattern.segs {
		if c.pattern.isParam(i) {
			if n.param == nil {
				n.param = newNode()
			}
			n = n.param
			continue
		}
		next, ok := n.literals[seg]
		if !ok {
			next = newNode()
			n.literals[seg] = next
		}
		n = next
	}
	n.routes[c.pattern.method] = c
}

type matchKind int

const (
	notFound matchKind = iota
	found
	methodNotAllowed
	optionsAnswer
)

type match struct {
	kind        matchKind
	route       *compiled
	paramValues []string // aligned with route.pattern.params (avoids map allocation)
	allowed     []string // sorted, for methodNotAllowed and optionsAnswer
}

type candidate struct {
	n      *node
	values []string
}

// match matches decoded segments. Among every route whose shape fits, the one that is most literal
// at the first differing position wins; if none has the method, the result lists the methods the
// path does have. paramBuf is a caller-provided stack buffer used to avoid heap allocations.
func (rt *router) match(method string, segments []string, paramBuf []string) match {
	// Fast path: pure literal walk with zero allocations when the exact literal route matches.
	if n := rt.walkLiteral(segments); n != nil {
		if route := lookupMethod(n, method); route != nil {
			return match{kind: found, route: route}
		}
	}

	var candBuf [4]candidate
	cands := candBuf[:0]
	collect(rt.root, segments, 0, paramBuf[:0], &cands)
	if len(cands) == 0 {
		return match{kind: notFound}
	}
	for _, c := range cands {
		if route := lookupMethod(c.n, method); route != nil {
			return match{kind: found, route: route, paramValues: c.values}
		}
	}
	allowed := map[string]bool{"OPTIONS": true}
	for _, c := range cands {
		for m := range c.n.routes {
			allowed[m] = true
		}
	}
	if allowed["GET"] {
		allowed["HEAD"] = true
	}
	list := make([]string, 0, len(allowed))
	for m := range allowed {
		list = append(list, m)
	}
	slices.Sort(list)
	if method == "OPTIONS" {
		return match{kind: optionsAnswer, allowed: list}
	}
	return match{kind: methodNotAllowed, allowed: list}
}

func (rt *router) walkLiteral(segs []string) *node {
	n := rt.root
	for _, seg := range segs {
		next, ok := n.literals[seg]
		if !ok {
			return nil
		}
		n = next
	}
	return n
}

func lookupMethod(n *node, method string) *compiled {
	route := n.routes[method]
	if route == nil && method == "HEAD" {
		route = n.routes["GET"]
	}
	return route
}

func collect(n *node, segs []string, i int, values []string, out *[]candidate) {
	if i == len(segs) {
		if len(n.routes) > 0 {
			var vals []string
			if len(values) > 0 {
				// Single-candidate fast path can reuse caller buffer if no further branch overwrites it;
				// clone only when there is already a candidate or multiple params could collide.
				if len(*out) == 0 && len(values) <= cap(values) {
					vals = values
				} else {
					vals = slices.Clone(values)
				}
			}
			*out = append(*out, candidate{n: n, values: vals})
		}
		return
	}
	seg := segs[i]
	if lit, ok := n.literals[seg]; ok {
		collect(lit, segs, i+1, values, out)
	}
	if n.param != nil && seg != "" {
		// If a literal branch already stored a candidate referencing values' backing array,
		// avoid clobbering it by cloning before appending.
		nextVals := values
		if len(*out) > 0 {
			nextVals = append(slices.Clone(values), seg)
		} else {
			nextVals = append(values, seg)
		}
		collect(n.param, segs, i+1, nextVals, out)
	}
}

func allowHeader(methods []string) string { return strings.Join(methods, ", ") }
