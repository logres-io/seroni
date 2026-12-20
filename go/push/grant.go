package push

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// The denial codes of a subscribe answer (push contract 6.1).
const (
	codeTopicForbidden = "TOPIC_FORBIDDEN"
	codeTicketInvalid  = "TICKET_INVALID"

	// codeClientForbidden answers a subscribe that names a client the credentials cannot use.
	codeClientForbidden = "CLIENT_FORBIDDEN"
)

// Denial is a topic a subscribe did not get, with why: TOPIC_FORBIDDEN (no rule allows it and no
// ticket grants it) or TICKET_INVALID (a ticket that names it grants nothing).
type Denial struct {
	Topic string `json:"topic"`
	Code  string `json:"code"`
}

// granter decides a subscribe: rules for the request's Context, tickets for whoever holds them.
type granter struct {
	application string
	rules       []Rule
	keys        *ticketKeys
	maxLifetime time.Duration
	multi       *multiApp // non-nil: many applications, application, rules and keys unused
}

// decision is what a subscribe gets.
type decision struct {
	sub      subscription
	platform bool
	granted  []string
	denied   []Denial
	expires  time.Time
	tickets  []ticket
	apps     []string // the applications of the granted topics (multi-application hosts)
}

// decide applies sections 6.1, 6.3 and 6.4. topics are checked and without duplicates. The errors
// are the answers: 400 for a malformed ticket, 401 for a request without credentials and without a
// valid ticket (it has no client), 403 NO_TOPICS when nothing was granted.
func (g *granter) decide(ctx context.Context, topics, rawTickets []string, creds Credentials, present bool, now time.Time) (decision, error) {
	return g.decideFor(ctx, topics, rawTickets, creds, "", present, now)
}

// decideFor is decide for a subscribe that names the client it wants (the body's client member, ""
// for none; push contract 17.16). With credentials the stream's client is the credentials' and a
// different one named is 403 CLIENT_FORBIDDEN; without, it is the first valid ticket's client that
// is the one named. On a multi-application host with a [TicketClientResolver], every valid ticket's
// client is resolved first, and so is the one named when it is compared with a ticket's.
func (g *granter) decideFor(ctx context.Context, topics, rawTickets []string, creds Credentials, want string, present bool, now time.Time) (decision, error) {
	check := ticketCheck{application: g.application, now: now, proofKey: creds.ProofKey, maxLifetime: g.maxLifetime}
	if g.multi != nil {
		check.multi, check.publicKey = true, g.multi.keys.PublicKey
	}
	d := decision{}
	for i, raw := range rawTickets {
		var t ticket
		var err error
		if g.multi != nil {
			t, err = checkTicket(raw, check)
		} else {
			t, err = g.keys.check(raw, check)
		}
		if err != nil {
			return decision{}, httpfw.Validation(fmt.Sprintf("tickets[%d] is malformed: not a JWS compact with a JSON header and claims", i))
		}
		d.tickets = append(d.tickets, t)
	}
	clients := g.ticketClients()
	for i := range d.tickets {
		t := &d.tickets[i]
		if !t.valid {
			continue
		}
		c, known, err := clients.resolve(ctx, t.app, t.client)
		if err != nil {
			return decision{}, err
		}
		if !known {
			t.valid, t.reason = false, reasonClientUnknown
			continue
		}
		t.client = c
	}
	var cx fw.Context
	switch {
	case present:
		cx = creds.Context
		d.sub.client = cx.Client().String()
		if want != "" && want != d.sub.client {
			return decision{}, httpfw.Forbidden(codeClientForbidden, "the credentials cannot subscribe for the client named")
		}
	default:
		for _, t := range d.tickets {
			if !t.valid {
				continue
			}
			if want != "" { // the client named, in the terms of the ticket's application
				c, known, err := clients.resolve(ctx, t.app, want)
				if err != nil {
					return decision{}, err
				}
				if !known || c != t.client {
					continue
				}
			}
			d.sub.client = t.client
			break
		}
		if d.sub.client == "" {
			return decision{}, httpfw.Unauthenticated("a subscribe without credentials needs a valid ticket")
		}
	}
	for i := range d.tickets {
		if d.tickets[i].valid && d.tickets[i].client != d.sub.client {
			d.tickets[i].valid, d.tickets[i].reason = false, reasonClientMismatch
		}
	}
	d.platform = d.sub.client == fw.PlatformClient.String()
	used := make([]bool, len(d.tickets))
	for _, topic := range topics {
		segs := strings.Split(topic, ":")
		if g.ruleAllows(cx, topic) {
			d.granted = append(d.granted, topic)
			continue
		}
		code := codeTopicForbidden
		granted := false
		for i, t := range d.tickets {
			if !matchesAny(t.pats, segs) {
				continue
			}
			if t.valid {
				granted, used[i] = true, true
				break
			}
			code = codeTicketInvalid
		}
		if granted {
			d.granted = append(d.granted, topic)
		} else {
			d.denied = append(d.denied, Denial{Topic: topic, Code: code})
		}
	}
	if len(d.granted) == 0 {
		return d, httpfw.NewError(http.StatusForbidden, "NO_TOPICS", "no topic was granted")
	}
	d.expires = now.Add(g.maxLifetime)
	if present && !creds.ExpiresAt.IsZero() && creds.ExpiresAt.Before(d.expires) {
		d.expires = creds.ExpiresAt
	}
	for i, t := range d.tickets {
		if used[i] {
			if t.streamExp.Before(d.expires) {
				d.expires = t.streamExp
			}
			if !present && d.sub.principal == "" {
				d.sub.principal = t.sub
			}
		}
	}
	d.expires = time.Unix(d.expires.Unix(), 0).UTC()
	if present {
		if p, ok := cx.Principal(); ok {
			d.sub.principal = p.String()
		}
		d.sub.device, d.sub.session = creds.Device, creds.Session
	}
	d.sub.topics = d.granted
	if g.multi != nil {
		d.apps = applicationsOf(d.granted)
	}
	return d, nil
}

// ticketClients resolves the clients tickets name, once per application and client in a subscribe.
type ticketClients struct {
	r    TicketClientResolver // nil: every client is taken as it is
	seen map[[2]string]resolvedClient
}

type resolvedClient struct {
	client string
	known  bool
}

// ticketClients returns the resolver of one subscribe.
func (g *granter) ticketClients() *ticketClients {
	if g.multi == nil || g.multi.clients == nil {
		return &ticketClients{}
	}
	return &ticketClients{r: g.multi.clients, seen: map[[2]string]resolvedClient{}}
}

// resolve returns the value pushes for client are logged under, in the terms of application; known
// is false when the resolver does not know the client or the application may not name it. The
// platform client's value is never resolved. Any other error of the resolver is returned as it is,
// to be the subscribe's answer.
func (c *ticketClients) resolve(ctx context.Context, application, client string) (string, bool, error) {
	if c.r == nil || client == platformClient {
		return client, true, nil
	}
	key := [2]string{application, client}
	if r, ok := c.seen[key]; ok {
		return r.client, r.known, nil
	}
	got, err := c.r.ResolveClient(ctx, application, client)
	switch {
	case errors.Is(err, ErrUnknownClient):
		c.seen[key] = resolvedClient{}
		return "", false, nil
	case err != nil:
		return "", false, err
	case !validClient(got) || got == platformClient: // a resolver never widens a ticket to every client
		return "", false, fmt.Errorf("push: the ticket client resolver answered %q for application %s, not a client", got, application)
	}
	c.seen[key] = resolvedClient{client: got, known: true}
	return got, true, nil
}

func (g *granter) ruleAllows(cx fw.Context, topic string) bool {
	rules := g.rules
	if g.multi != nil { // only the rules of the topic's own application
		rules = g.multi.rulesOf(applicationOf(topic))
	}
	for _, r := range rules {
		if r.Allows(cx, topic) {
			return true
		}
	}
	return false
}

func matchesAny(pats []pattern, topic []string) bool {
	for _, p := range pats {
		if p.matchAny(topic) {
			return true
		}
	}
	return false
}
