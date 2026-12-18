package push

import (
	"bytes"
	"encoding/json/v2"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/internal/b64url"
)

// The checked mint and the ticket route (push contract 6.4a): the tests of its rule 5.

// headerContext resolves a Context from headers, as a session or a bearer token would: no X-Client
// is no Context.
type headerContext struct{}

func (headerContext) Resolve(r *http.Request) (fw.Context, error) {
	client := r.Header.Get("X-Client")
	if client == "" {
		return fw.Context{}, httpfw.Unauthenticated("sign in")
	}
	cx := fw.ContextFor(fw.MustClientID(client))
	if p := r.Header.Get("X-Principal"); p != "" {
		cx = cx.WithPrincipal(fw.MustPrincipalID(p))
	}
	var perms []fw.Permission
	for p := range strings.FieldsSeq(r.Header.Get("X-Permissions")) {
		perms = append(perms, fw.MustPermission(p))
	}
	return cx.WithPermissions(perms...), nil
}

// ticketRig is a service (push.driver platform, the default rules of the harness) with its ticket
// route served as an application would serve it.
type ticketRig struct {
	t    *testing.T
	n    *node
	h    http.Handler
	path string
	logs *bytes.Buffer
}

func newTicketRig(t *testing.T, c nodeConfig, opts ...TicketRouteOption) *ticketRig {
	t.Helper()
	c.service = true
	return newTicketRigOn(t, platformDatabase(t), c, opts...)
}

func newTicketRigOn(t *testing.T, url string, c nodeConfig, opts ...TicketRouteOption) *ticketRig {
	t.Helper()
	logs := &bytes.Buffer{}
	c.logs = logs
	n, err := tryNode(t, url, c)
	if err != nil {
		t.Fatal(err)
	}
	routes, err := n.p.TicketRoutes(opts...)
	if err != nil {
		t.Fatal(err)
	}
	h, err := httpfw.Compile([]*httpfw.Routes{routes}, httpfw.WithResolver(headerContext{}))
	if err != nil {
		t.Fatal(err)
	}
	return &ticketRig{t: t, n: n, h: h, path: "/api/push/ticket", logs: logs}
}

// ann is a clerk of acme who may view orders; bob holds nothing.
var (
	annHeaders = []string{"X-Client", "acme", "X-Principal", "prn_ann", "X-Permissions", "test:order:view test:news:view"}
	bobHeaders = []string{"X-Client", "acme", "X-Principal", "prn_bob"}
)

func (r *ticketRig) post(body string, headers ...string) *httptest.ResponseRecorder {
	r.t.Helper()
	req := httptest.NewRequest(http.MethodPost, r.path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	r.h.ServeHTTP(rec, req)
	return rec
}

func (r *ticketRig) ask(who []string, topics ...string) *httptest.ResponseRecorder {
	r.t.Helper()
	body, err := json.Marshal(map[string][]string{"topics": topics})
	if err != nil {
		r.t.Fatal(err)
	}
	return r.post(string(body), who...)
}

// ticketClaims decodes a ticket's payload. The ticket itself is never printed.
func ticketClaimsOf(t *testing.T, ticket string) map[string]any {
	t.Helper()
	parts := strings.Split(ticket, ".")
	if len(parts) != 3 {
		t.Fatalf("the ticket has %d parts, want a compact JWS", len(parts))
	}
	payload, err := b64url.Decode(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil {
		t.Fatal(err)
	}
	return claims
}

func manyTopics(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = "test:public"
	}
	return out
}

func TestTheTicketRouteMintsWhatTheRulesAllow(t *testing.T) {
	t.Parallel()
	r := newTicketRig(t, nodeConfig{})
	topics := []string{"test:order:ord_7", "test:user:prn_ann", "test:client:acme:news", "test:public"}
	got := r.ask(annHeaders, topics...)
	if got.Code != http.StatusOK || got.Header().Get("Cache-Control") != "no-store" ||
		!strings.HasPrefix(got.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("%d %v %s", got.Code, got.Header(), got.Body.String())
	}
	var answer map[string]string
	if err := json.Unmarshal(got.Body.Bytes(), &answer); err != nil || len(answer) != 1 {
		t.Fatalf("the answer is not {ticket}: %v", err)
	}
	claims := ticketClaimsOf(t, answer["ticket"])
	var granted []string
	for _, v := range claims["topics"].([]any) {
		granted = append(granted, v.(string))
	}
	if claims["iss"] != "test" || claims["aud"] != TicketAudience || claims["client"] != "acme" || claims["sub"] != "prn_ann" ||
		strings.Join(granted, " ") != strings.Join(topics, " ") ||
		claims["exp"].(float64)-claims["iat"].(float64) != TicketTTL.Seconds() || claims["cnf"] != nil || claims["stream-exp"] != nil {
		t.Errorf("claims %v", claims)
	}
	// the gateway accepts it: the ticket verifies with the module's own keys
	if _, err := r.n.p.keysSet.check(answer["ticket"], ticketCheck{application: "test", now: r.n.clock.Now(), maxLifetime: time.Hour}); err != nil {
		t.Errorf("the ticket does not verify: %v", err)
	}
	// a public topic needs no permission, the caller's own topic no permission either
	if got := r.ask(bobHeaders, "test:public", "test:user:prn_bob"); got.Code != http.StatusOK {
		t.Errorf("bob's own topics: %d %s", got.Code, got.Body.String())
	}
	// the most topics a ticket grants
	if got := r.ask(bobHeaders, manyTopics(MaxTicketTopics)...); got.Code != http.StatusOK {
		t.Errorf("100 topics: %d %s", got.Code, got.Body.String())
	}
	if strings.Contains(r.logs.String(), answer["ticket"]) {
		t.Error("the ticket is in the log")
	}
}

func TestTheTicketRouteNeedsAContext(t *testing.T) {
	t.Parallel()
	r := newTicketRig(t, nodeConfig{})
	got := r.ask(nil, "test:public")
	if got.Code != http.StatusUnauthorized || strings.Contains(got.Body.String(), `"ticket"`) {
		t.Errorf("%d %s", got.Code, got.Body.String())
	}
}

func TestTheTicketRouteRefusesATopicNoRuleAllows(t *testing.T) {
	t.Parallel()
	r := newTicketRig(t, nodeConfig{})
	for name, c := range map[string]struct {
		who    []string
		topics []string
	}{
		"another principal's topic":         {annHeaders, []string{"test:user:prn_bob"}},
		"a permission he lacks":             {bobHeaders, []string{"test:order:ord_7"}},
		"another client's topic":            {annHeaders, []string{"test:client:globex:news"}},
		"a topic no rule names":             {annHeaders, []string{"test:invoice:inv_1"}},
		"a rule's shape, longer":            {annHeaders, []string{"test:user:prn_ann:extra"}},
		"one refused among allowed":         {annHeaders, []string{"test:public", "test:user:prn_ann", "test:user:prn_bob", "test:order:ord_7"}},
		"refused last":                      {bobHeaders, []string{"test:public", "test:order:ord_7"}},
		"refused first":                     {bobHeaders, []string{"test:order:ord_7", "test:public"}},
		"no principal, a principal's topic": {[]string{"X-Client", "acme"}, []string{"test:user:prn_ann"}},
	} {
		got := r.ask(c.who, c.topics...)
		if got.Code != http.StatusForbidden || !strings.Contains(got.Body.String(), `"TOPIC_FORBIDDEN"`) || strings.Contains(got.Body.String(), `"ticket"`) {
			t.Errorf("%s: %d %s", name, got.Code, got.Body.String())
		}
		for _, topic := range c.topics {
			if strings.Contains(got.Body.String(), topic) {
				t.Errorf("%s: the refusal names %s", name, topic)
			}
		}
	}
	// a refusal is logged with the caller and the number of topics, never the topics
	logged := r.logs.String()
	if !strings.Contains(logged, "a ticket was refused") || !strings.Contains(logged, "client=acme") ||
		!strings.Contains(logged, "principal=prn_bob") || !strings.Contains(logged, "topics=4") {
		t.Errorf("the refusal's log line: %s", logged)
	}
	for _, value := range []string{"ord_7", "inv_1", "globex", "test:user", "test:public"} {
		if strings.Contains(logged, value) {
			t.Errorf("the log holds a topic's value (%s): %s", value, logged)
		}
	}
}

func TestTheTicketRouteRefusesWhatIsNotAConcreteTopicOfThisApplication(t *testing.T) {
	t.Parallel()
	r := newTicketRig(t, nodeConfig{})
	for name, topics := range map[string][]string{
		"no topics":                    {},
		"101 topics":                   manyTopics(MaxTicketTopics + 1),
		"a pattern":                    {"test:user:{principal}"},
		"a placeholder":                {"test:order:{id}"},
		"a wildcard":                   {"test:*"},
		"another application":          {"billing:user:prn_ann"},
		"another application's public": {"other:public"},
		"the application alone":        {"test"},
		"an empty segment":             {"test::news"},
		"a space":                      {"test:user:prn ann"},
		"empty":                        {""},
		"a prefix of the code":         {"test-eu:public"},
		"invalid among allowed":        {"test:public", "billing:public"},
		"a pattern among allowed":      {"test:public", "test:order:{id}"},
	} {
		got := r.ask(annHeaders, topics...)
		if got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), `"VALIDATION"`) || strings.Contains(got.Body.String(), `"ticket"`) {
			t.Errorf("%s: %d %s", name, got.Code, got.Body.String())
		}
	}
	for name, body := range map[string]string{
		"not JSON":          `topics=test:public`,
		"topics not a list": `{"topics":"test:public"}`,
		"a topic not text":  `{"topics":[7]}`,
		"an unknown member": `{"topics":["test:public"],"ttl":86400}`,
		"no topics member":  `{}`,
		"null":              `null`,
		"an empty body":     ``,
	} {
		if got := r.post(body, annHeaders...); got.Code != http.StatusBadRequest || strings.Contains(got.Body.String(), `"ticket"`) {
			t.Errorf("%s: %d %s", name, got.Code, got.Body.String())
		}
	}
	if got := r.post(`{"topics":["test:public"]}`, append([]string{"Content-Type", "text/plain"}, annHeaders...)...); got.Code != http.StatusUnsupportedMediaType {
		t.Errorf("not JSON by its content type: %d", got.Code)
	}
	if got := r.post(`{"topics":["test:`+strings.Repeat("a", MaxTicketBody)+`"]}`, annHeaders...); got.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("a body over the limit: %d", got.Code)
	}
}

// A service always has a ticket key (start-up refuses without one). A multi-application host that
// mints no tickets (OptionalTicketKey) answers the route 503, as its plain mint refuses.
func TestTheTicketRouteWithoutATicketKeyIsUnavailable(t *testing.T) {
	t.Parallel()
	cfg := newWorld().multi()
	cfg.env = map[string]string{"PUSH_TICKET_KEY": ""}
	r := newTicketRigOn(t, fwtest.NewDatabase(t).URL, cfg)
	got := r.ask(annHeaders, "test:public")
	if got.Code != http.StatusServiceUnavailable || !strings.Contains(got.Body.String(), `"UNAVAILABLE"`) || strings.Contains(got.Body.String(), `"ticket"`) {
		t.Errorf("%d %s", got.Code, got.Body.String())
	}
	if _, err := r.n.p.TicketUnderRules(fw.ContextFor(fw.MustClientID("acme")), "test:public"); !errors.Is(err, ErrNoTicketKey) {
		t.Errorf("TicketUnderRules without a key: %v", err)
	}
	if _, err := r.n.p.Ticket(fw.ContextFor(fw.MustClientID("acme")), "test:public"); !errors.Is(err, ErrNoTicketKey) {
		t.Errorf("Ticket without a key: %v", err)
	}
}

func TestTheTicketRoutePrefix(t *testing.T) {
	t.Parallel()
	r := newTicketRig(t, nodeConfig{}, TicketPrefix("/v1/orders"))
	if got := r.ask(annHeaders, "test:public"); got.Code != http.StatusNotFound {
		t.Errorf("the default path with another prefix: %d", got.Code)
	}
	r.path = "/v1/orders/push/ticket"
	if got := r.ask(annHeaders, "test:public"); got.Code != http.StatusOK {
		t.Errorf("the prefixed path: %d %s", got.Code, got.Body.String())
	}
	if rt, err := r.n.p.TicketRoutes(TicketPrefix("")); err != nil || rt == nil {
		t.Errorf("an empty prefix: %v", err)
	}
	for _, bad := range []string{"api", "/api/", "/a b", "/{x}", "/api?x=1", "//api"} {
		if _, err := r.n.p.TicketRoutes(TicketPrefix(bad)); err == nil {
			t.Errorf("prefix %q accepted", bad)
		}
	}
}

// The checked mint, called directly: its typed refusals, and that the plain mint still grants what
// the rules would refuse (it is for an application that has done its own check).
func TestTicketUnderRules(t *testing.T) {
	t.Parallel()
	r := newTicketRig(t, nodeConfig{})
	ann := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("prn_ann")).WithPermissions(fw.MustPermission("test:order:view"))
	bob := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("prn_bob"))
	p := r.n.p
	if ticket, err := p.TicketUnderRules(ann, "test:order:ord_7", "test:user:prn_ann"); err != nil || ticket == "" {
		t.Fatalf("allowed: %v", err)
	}
	for name, c := range map[string]struct {
		cx     fw.Context
		topics []string
		want   error
	}{
		"no Context":                {fw.Context{}, []string{"test:public"}, fw.ErrZeroContext},
		"no topics":                 {ann, nil, ErrInvalidTicketTopic},
		"101 topics":                {ann, manyTopics(MaxTicketTopics + 1), ErrInvalidTicketTopic},
		"a pattern":                 {ann, []string{"test:order:{id}"}, ErrInvalidTicketTopic},
		"another application":       {ann, []string{"billing:order:ord_7"}, ErrInvalidTicketTopic},
		"invalid before forbidden":  {bob, []string{"test:order:ord_7", "billing:public"}, ErrInvalidTicketTopic},
		"forbidden":                 {bob, []string{"test:order:ord_7"}, ErrTopicForbidden},
		"one refused among allowed": {bob, []string{"test:public", "test:user:prn_bob", "test:user:prn_ann"}, ErrTopicForbidden},
	} {
		ticket, err := p.TicketUnderRules(c.cx, c.topics...)
		if !errors.Is(err, c.want) || ticket != "" {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
		for _, topic := range c.topics {
			if err != nil && topic != "" && strings.Contains(err.Error(), topic) {
				t.Errorf("%s: the error holds a topic: %v", name, err)
			}
		}
	}
	// the plain mint checks no rule: it is the application's own check that stands before it
	if ticket, err := p.Ticket(bob, "test:order:ord_7", "test:order:{id}"); err != nil || ticket == "" {
		t.Errorf("the plain mint: %v", err)
	}
}
