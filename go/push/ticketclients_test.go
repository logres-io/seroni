package push

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
)

// A multi-application host resolves the client a ticket names to the value it logs pushes under
// (push contract 17.16, TicketClientsFrom): a service names its client by identifier, the host logs
// its pushes under the platform's id for it.

// loggedAcme is the value the host logs acme's pushes under.
const loggedAcme = "clt_0acme"

// clientDirectory is a TicketClientResolver over a fixed table, recording its calls.
type clientDirectory struct {
	mu     sync.Mutex
	known  map[string]string // "{application}/{client}" -> the value pushes are logged under
	fail   error             // non-nil: every call answers it
	answer string            // non-empty: every call answers it
	calls  []string
}

func newClientDirectory() *clientDirectory {
	return &clientDirectory{known: map[string]string{
		"alpha/acme": loggedAcme, "alpha/" + loggedAcme: loggedAcme,
		"beta/acme": loggedAcme, "beta/" + loggedAcme: loggedAcme,
	}}
}

func (d *clientDirectory) ResolveClient(_ context.Context, application, client string) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls = append(d.calls, application+"/"+client)
	switch {
	case d.fail != nil:
		return "", d.fail
	case d.answer != "":
		return d.answer, nil
	}
	if c, ok := d.known[application+"/"+client]; ok {
		return c, nil
	}
	return "", fmt.Errorf("%w: %s of %s", ErrUnknownClient, client, application)
}

// took returns the calls since the last took.
func (d *clientDirectory) took() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	s := strings.Join(d.calls, " ")
	d.calls = nil
	return s
}

func (d *clientDirectory) set(fail error, answer string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.fail, d.answer = fail, answer
}

func TestMultiAppTicketClientResolver(t *testing.T) {
	t.Parallel()
	w := newWorld()
	alpha := w.addApp(t, "alpha", "a1", 1)
	beta := w.addApp(t, "beta", "b1", 2)
	dir := newClientDirectory()
	n := startNode(t, fwtest.NewDatabase(t).URL, nodeConfig{
		declare:     func(*Declared) {},
		declareOpts: []DeclareOption{OptionalTicketKey()},
		opts:        []Option{MultiApplication(w, w, AppLimitsFrom(w), TicketClientsFrom(dir))},
	})
	order := []string{"alpha:order:7"}
	byIdentifier := mint(t, alpha, "alpha", "acme", "alpha:order:{id}")

	t.Run("a ticket naming its client by identifier is delivered the pushes logged under the id", func(t *testing.T) {
		a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}})
		if a.status != 200 {
			t.Fatalf("%d %s", a.status, a.body)
		}
		token := a.json(t)["streamToken"].(string)
		if c := n.streamClaims(token).Client; c != loggedAcme {
			t.Fatalf("stream client %q, want %q", c, loggedAcme)
		}
		if got := dir.took(); got != "alpha/acme" {
			t.Errorf("resolver calls %q", got)
		}
		c := n.listen(token, "")
		c.greeting()
		n.publish(fw.MustClientID("acme"), "alpha:order:7", "order.updated", map[string]any{"v": 1}) // another client's value: not this stream's
		n.publish(fw.MustClientID(loggedAcme), "alpha:order:7", "order.updated", map[string]any{"v": 2})
		if f := c.next(); !strings.Contains(f, `"data":{"v":2}`) {
			t.Errorf("frame %q, want the push logged under %s", f, loggedAcme)
		}
	})

	t.Run("each distinct application and client is resolved once", func(t *testing.T) {
		second := mint(t, alpha, "alpha", "acme", "alpha:invoice:{id}")
		other := mint(t, beta, "beta", "acme", "beta:chat:{room}")
		a := n.post(map[string]any{
			"topics": []string{"alpha:order:7", "alpha:invoice:1", "beta:chat:x"}, "tickets": []string{byIdentifier, second, other},
		})
		if a.status != 200 || denials(a.json(t)["denied"]) != "" {
			t.Fatalf("%d %s", a.status, a.body)
		}
		if got := dir.took(); got != "alpha/acme beta/acme" {
			t.Errorf("resolver calls %q", got)
		}
	})

	t.Run("credentials with the id and a ticket naming the identifier are one client", func(t *testing.T) {
		a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}}, "X-Client", loggedAcme, "X-Principal", "prn_1")
		if a.status != 200 {
			t.Fatalf("%d %s", a.status, a.body)
		}
		m := a.json(t)
		if g := strings.Join(toStrings(m["granted"]), " "); g != "alpha:order:7" {
			t.Errorf("granted %q, denied %s", g, denials(m["denied"]))
		}
		if c := n.streamClaims(m["streamToken"].(string)).Client; c != loggedAcme {
			t.Errorf("stream client %q", c)
		}
		dir.took()
	})

	t.Run("the client member is resolved in the ticket's application", func(t *testing.T) {
		for _, named := range []string{"acme", loggedAcme} {
			a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}, "client": named})
			if a.status != 200 {
				t.Errorf("client %s: %d %s", named, a.status, a.body)
				continue
			}
			if c := n.streamClaims(a.json(t)["streamToken"].(string)).Client; c != loggedAcme {
				t.Errorf("client %s: stream client %q", named, c)
			}
		}
		if a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}, "client": "nobody"}); a.status != 401 {
			t.Errorf("a client named that no ticket names: %d %s", a.status, a.body)
		}
		dir.took()
	})

	t.Run("an unknown client makes the ticket invalid, not the subscribe", func(t *testing.T) {
		unknown := mint(t, alpha, "alpha", "nobody", "alpha:order:{id}")
		chat := mint(t, beta, "beta", "acme", "beta:chat:{room}")
		a := n.post(map[string]any{"topics": []string{"alpha:order:7", "beta:chat:x"}, "tickets": []string{unknown, chat}})
		if a.status != 200 {
			t.Fatalf("%d %s", a.status, a.body)
		}
		if d := denials(a.json(t)["denied"]); d != "alpha:order:7=TICKET_INVALID" {
			t.Errorf("denied %s", d)
		}
		if a := n.post(map[string]any{"topics": order, "tickets": []string{unknown}}); a.status != 401 {
			t.Errorf("only the unknown client's ticket: %d %s", a.status, a.body)
		}
		// NO_TOPICS comes with the decision and its tickets: the reason is read from it
		d, err := n.p.granter.decide(t.Context(), order, []string{unknown}, Credentials{Context: fw.ContextFor(fw.MustClientID(loggedAcme))}, true, begin)
		if len(d.tickets) != 1 || d.tickets[0].valid || d.tickets[0].reason != reasonClientUnknown {
			t.Errorf("tickets %+v (%v), want one invalid with reason %s", d.tickets, err, reasonClientUnknown)
		}
		dir.took()
	})

	t.Run("a failing store fails the subscribe with the resolver's answer", func(t *testing.T) {
		dir.set(httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", "the client directory is not reachable"), "")
		if a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}}); a.status != 503 || a.code() != "UNAVAILABLE" {
			t.Errorf("an httpfw error: %d %s", a.status, a.body)
		}
		dir.set(errors.New("connection refused"), "")
		if a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}}); a.status != 500 {
			t.Errorf("another error: %d %s", a.status, a.body)
		}
		// a resolver that answers the platform client would widen the ticket to every client
		dir.set(nil, platformClient)
		if a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}}); a.status != 500 {
			t.Errorf("an answer of the platform client: %d %s", a.status, a.body)
		}
		dir.set(nil, "")
	})

	t.Run("the platform client is never resolved", func(t *testing.T) {
		dir.took()
		wide := mint(t, alpha, "alpha", platformClient, "alpha:order:{id}")
		a := n.post(map[string]any{"topics": order, "tickets": []string{wide}})
		if a.status != 200 {
			t.Fatalf("%d %s", a.status, a.body)
		}
		if c := n.streamClaims(a.json(t)["streamToken"].(string)).Client; c != platformClient {
			t.Errorf("stream client %q", c)
		}
		if got := dir.took(); got != "" {
			t.Errorf("resolver calls %q", got)
		}
	})
}

// Without a resolver a ticket's client is taken as it is: the behaviour before TicketClientsFrom.
func TestMultiAppTicketClientsWithoutResolver(t *testing.T) {
	t.Parallel()
	w := newWorld()
	alpha := w.addApp(t, "alpha", "a1", 1)
	n := startNode(t, fwtest.NewDatabase(t).URL, w.multi())
	order := []string{"alpha:order:7"}
	byIdentifier := mint(t, alpha, "alpha", "acme", "alpha:order:{id}")

	a := n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}})
	if a.status != 200 {
		t.Fatalf("%d %s", a.status, a.body)
	}
	if c := n.streamClaims(a.json(t)["streamToken"].(string)).Client; c != "acme" {
		t.Errorf("stream client %q, want the ticket's as it is", c)
	}
	a = n.post(map[string]any{"topics": order, "tickets": []string{byIdentifier}}, "X-Client", loggedAcme, "X-Principal", "prn_1")
	if a.status != 403 || a.code() != "NO_TOPICS" {
		t.Errorf("credentials of the id, a ticket of the identifier: %d %s", a.status, a.body)
	}
	d, _ := n.p.granter.decide(t.Context(), order, []string{byIdentifier}, Credentials{Context: fw.ContextFor(fw.MustClientID(loggedAcme))}, true, begin)
	if len(d.tickets) != 1 || d.tickets[0].reason != reasonClientMismatch {
		t.Errorf("tickets %+v, want one invalid with reason %s", d.tickets, reasonClientMismatch)
	}
}
