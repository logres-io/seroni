package push

import (
	"errors"
	"fmt"
	"net/http"
	"regexp"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// The checked mint and the ticket route (push contract 6.4a). [Pushes.Ticket] checks nothing about
// who may read a topic: a ticket grants its topics to whoever holds it, and the gateway applies no
// rule to a subscriber that presents only a ticket. An endpoint that minted whatever it was asked
// would give every signed-in caller every topic. [Pushes.TicketUnderRules] is the access check
// ready-made, and [Pushes.TicketRoutes] the endpoint.

// ErrNoTicketKey is what the mints return when no push.ticket.key is configured.
var ErrNoTicketKey = errors.New("push: no push.ticket.key is configured; this host mints no tickets")

// ErrInvalidTicketTopic is what [Pushes.TicketUnderRules] returns for a request it cannot check
// against the rules: no topic, more than [MaxTicketTopics], or a topic that is not a well-formed
// concrete topic of this application (a pattern or a placeholder is one such). The error never holds
// a topic's value.
var ErrInvalidTicketTopic = errors.New("push: a ticket under the rules is for 1 to 100 concrete topics of this application")

// ErrTopicForbidden is what [Pushes.TicketUnderRules] returns when the declared rules do not allow
// the Context one of the topics. Nothing was minted. The error never holds a topic's value.
var ErrTopicForbidden = errors.New("push: the declared rules do not allow one of the topics")

// TicketUnderRules is the checked mint (push contract 6.4a): a ticket for topics, minted only when
// every one is a well-formed concrete topic of this application and is allowed, for cx, by at least
// one declared rule ([Declared.Topic], [Declared.PublicTopic]; [Rule.Allows] decides, as it does at
// a gateway). One topic that no rule allows refuses the whole request: the error is
// [ErrTopicForbidden] and nothing is minted. A request the rules cannot be asked about is
// [ErrInvalidTicketTopic]; a host without a ticket key answers [ErrNoTicketKey].
//
// Use it wherever a reader asks for the topics: it is what [Pushes.TicketRoutes] and the
// server-rendered UI's ticket route call. Use [Pushes.Ticket] or [Pushes.TicketWith] only after an
// access check of the application's own that the rules cannot express: a ticket for a pattern, one
// bound to a key, one with a stream expiry, or "this user may see order 7 and not order 8".
func (p *Pushes) TicketUnderRules(cx fw.Context, topics ...string) (string, error) {
	if cx.IsZero() {
		return "", fw.ErrZeroContext
	}
	if p.keysSet == nil {
		// only a multi-application host that mints nothing has no key: a service does not start
		// without one
		return "", ErrNoTicketKey
	}
	if len(topics) == 0 || len(topics) > MaxTicketTopics {
		return "", ErrInvalidTicketTopic
	}
	for _, topic := range topics {
		if CheckTopic(topic) != nil || applicationOf(topic) != p.app {
			return "", ErrInvalidTicketTopic
		}
	}
	for _, topic := range topics {
		if !p.granter.ruleAllows(cx, topic) {
			return "", ErrTopicForbidden
		}
	}
	return p.Ticket(cx, topics...)
}

// DefaultTicketPrefix is the path [Pushes.TicketRoutes] hangs the ticket route off unless
// [TicketPrefix] says otherwise: the API prefix.
const DefaultTicketPrefix = "/api"

// MaxTicketBody bounds the body of a ticket route: 100 topics of 255 characters with their JSON.
const MaxTicketBody = 64 << 10

// TicketRouteOption changes [Pushes.TicketRoutes].
type TicketRouteOption func(*ticketRoute)

type ticketRoute struct {
	prefix string
}

// TicketPrefix sets the path the ticket route hangs off (default "/api"): POST
// {prefix}/push/ticket. It is literal path segments, or "" for none.
func TicketPrefix(prefix string) TicketRouteOption {
	return func(o *ticketRoute) { o.prefix = prefix }
}

var ticketPrefixPattern = regexp.MustCompile(`^(/[A-Za-z0-9_-]+)*$`)

// TicketRoutes is the ready-made ticket route for a browser front end (push contract 6.4a):
//
//	POST {prefix}/push/ticket    {"topics": ["orders:client:acme:board"]}    ->    {"ticket": "..."}
//
// Pass the table among the tables of httpfw.NewServer. The route requires a Context, as the
// service's other routes get it (a session or a bearer token); under a cookie session the sessions'
// cross-origin guard applies to it as to any other post. It is [Pushes.ServeTicket]: the checked
// mint and nothing else, so an application does not write a ticket endpoint and cannot forget the
// access check. Declare a rule for every topic a front end follows.
func (p *Pushes) TicketRoutes(opts ...TicketRouteOption) (*httpfw.Routes, error) {
	o := ticketRoute{prefix: DefaultTicketPrefix}
	for _, f := range opts {
		f(&o)
	}
	if !ticketPrefixPattern.MatchString(o.prefix) {
		return nil, fmt.Errorf("push: ticket prefix %q is not literal path segments", o.prefix)
	}
	rt := httpfw.NewRoutes(ModuleID + "-ticket")
	rt.HandleContext("POST "+o.prefix+"/push/ticket", p.ServeTicket, httpfw.MaxBody(MaxTicketBody))
	return rt, nil
}

// ticketRequest is the ticket route's body.
type ticketRequest struct {
	Topics []string `json:"topics"`
}

// ticketResponse is the ticket route's answer.
type ticketResponse struct {
	Ticket string `json:"ticket"`
}

// ServeTicket is the handler of a ticket route (push contract 6.4a rule 2), for a table that
// registers it under a path of its own with HandleContext and httpfw.MaxBody([MaxTicketBody]);
// [Pushes.TicketRoutes] and the server-rendered UI's ticket route are that. It reads
// {"topics": [...]}, calls [Pushes.TicketUnderRules] for the request's Context and answers
// {"ticket": "..."} with Cache-Control: no-store, or:
//
//	400 VALIDATION        the body is not that JSON; no topic or more than 100; a topic that is
//	                      not a well-formed concrete topic of this application
//	403 TOPIC_FORBIDDEN   a topic the declared rules do not allow this Context; the message names
//	                      no topic
//	503 UNAVAILABLE       no push.ticket.key is configured (a multi-application host that mints
//	                      nothing; a service does not start without the key)
//
// The ticket is never logged. A refusal is logged with the caller and the number of topics, never
// the topics, which may hold identifiers.
func (p *Pushes) ServeTicket(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	body, err := httpfw.DecodeJSON[ticketRequest](r)
	if err != nil {
		return err
	}
	ticket, err := p.TicketUnderRules(cx, body.Topics...)
	switch {
	case errors.Is(err, ErrInvalidTicketTopic):
		return httpfw.Validation(fmt.Sprintf("A ticket is for 1 to %d concrete push topics of this application.", MaxTicketTopics))
	case errors.Is(err, ErrTopicForbidden):
		principal := ""
		if pr, ok := cx.Principal(); ok {
			principal = pr.String()
		}
		p.logger.InfoContext(r.Context(), "push: a ticket was refused: the declared rules do not allow one of the topics",
			"client", cx.Client().String(), "principal", principal, "topics", len(body.Topics))
		return httpfw.Forbidden("TOPIC_FORBIDDEN", "You may not follow one of these topics.")
	case errors.Is(err, ErrNoTicketKey):
		return httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", "This service mints no push tickets.")
	case err != nil:
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	return httpfw.JSON(w, http.StatusOK, ticketResponse{Ticket: ticket})
}
