package fwui

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/a-h/templ"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/kit"
)

// PushScript is the asset name of the island that defines the <fc-push> element.
const PushScript = "fc-push.js"

// DefaultPushPrefix is the path the ticket route hangs off unless [PushPrefix] says otherwise.
const DefaultPushPrefix = "/ui"

// maxTicketBody bounds the ticket route's body: 100 topics of 255 characters with their JSON.
const maxTicketBody = 64 << 10

// WithPushGateway tells the module where the platform's push gateway is, so pages can update the
// moment a push arrives (server-rendered-ui contract section 21): baseURL is the gateway's public
// base URL, {platform}/api, as the browser reaches it (logres Platform.PushBaseURL gives the
// configured one). Build adds the gateway's origin to the page policy's connect-src and loads
// fc-push.js in every document. An empty baseURL is no gateway: pages then stay live through the
// polling bridge ([Live]).
//
// The URL is https://host[:port] followed by path segments (kit.PushGatewayOrigin); anything else
// fails Build. When APP_ENV is local or test, two more things hold, for a platform on a
// developer's machine:
//
//   - A plain-http URL on a loopback host, http://localhost[:port] or http://127.0.0.1[:port]
//     followed by path segments (kit.LoopbackPushGatewayOrigin), is a gateway like any other: Build
//     adds views.WithLoopbackConnectSources and the listeners are rendered with AllowLoopback. Write
//     a platform that listens on [::1] as localhost: a page policy cannot name an IPv6 address.
//   - A plain-http URL on any other host (a platform named inside a container network, which a
//     browser could not reach anyway) is not used: Build logs one warning and goes on without a
//     gateway, so the pages poll.
//
// In every other environment a plain-http URL fails Build.
//
// The gateway answers a browser only from an origin in the platform's allowed origins: an operator
// adds the service's origin there. Nothing registers it.
func WithPushGateway(baseURL string) Option {
	return func(o *options) { o.pushGateway = baseURL }
}

// pushGateway checks the configured gateway: the URL to use ("" for none), its origin, and whether
// it is a plain-http loopback gateway, which only local and test take.
func pushGateway(environment, baseURL string, warn func(string)) (gateway, origin string, loopback bool, err error) {
	if baseURL == "" {
		return "", "", false, nil
	}
	if origin, ok := kit.PushGatewayOrigin(baseURL); ok {
		return baseURL, origin, false, nil
	}
	local := environment == "local" || environment == "test"
	if origin, ok := kit.LoopbackPushGatewayOrigin(baseURL); ok {
		if local {
			return baseURL, origin, true, nil
		}
		return "", "", false, errors.New("ui: a plain-http push gateway on a loopback host is for the local and test environments only; " +
			"the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api")
	}
	if rest, plain := strings.CutPrefix(baseURL, "http://"); plain && local {
		if _, ok := kit.PushGatewayOrigin("https://" + rest); ok {
			warn("ui: the push gateway is plain http on a host that is not localhost or 127.0.0.1, which the page policy does not allow; pages use the polling bridge")
			return "", "", false, nil
		}
	}
	if local {
		return "", "", false, errors.New("ui: the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api, " +
			"or in local and test http://localhost[:port] or http://127.0.0.1[:port] followed by path segments (write [::1] as localhost)")
	}
	return "", "", false, errors.New("ui: the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api")
}

// PushGateway is the push gateway's base URL the module was built with ([WithPushGateway]), "" when
// it has none.
func (m *Module) PushGateway() string { return m.pushGateway }

// PushListeners is what lets a server-rendered page update the moment a push arrives (contract
// section 21): the service's ticket route, and the kit's [kit.PushListener] with the module's
// gateway and that route filled in. Build one with [NewPushListeners] and pass
// [PushListeners.Routes] among the server's route tables.
//
//	live, err := fwui.NewPushListeners(ui, pushes)
//	...
//	// in a page: the page asks for itself again when the board changes
//	@live.Listener("board-live", "/orders", "orders:board")
//
// The service holds no stream. The element listens at the gateway from the browser with a ticket
// from the ticket route; a push is only the signal, and the fragment comes from an ordinary request
// that applies the normal access checks.
type PushListeners struct {
	mod    *Module
	pushes *push.Pushes
	prefix string
	routes *httpfw.Routes
}

// PushListenerOption changes how [NewPushListeners] builds.
type PushListenerOption func(*PushListeners)

// PushPrefix sets the path the ticket route hangs off (default "/ui"): POST {prefix}/push/ticket.
// It is literal segments.
func PushPrefix(prefix string) PushListenerOption {
	return func(p *PushListeners) { p.prefix = prefix }
}

// NewPushListeners builds the ticket route over the push module, which mints the tickets and holds
// the declared topic rules. The route is registered whether the module has a gateway or not.
func NewPushListeners(mod *Module, pushes *push.Pushes, opts ...PushListenerOption) (*PushListeners, error) {
	if mod == nil || pushes == nil {
		return nil, errors.New("fwui: NewPushListeners needs the UI module and the push module")
	}
	p := &PushListeners{mod: mod, pushes: pushes, prefix: DefaultPushPrefix}
	for _, o := range opts {
		o(p)
	}
	if !longRunPrefix.MatchString(p.prefix) {
		return nil, fmt.Errorf("fwui: push prefix %q is not literal path segments", p.prefix)
	}
	rt := httpfw.NewRoutes(ModuleID + "-push")
	rt.HandleContext("POST "+p.TicketPath(), p.serveTicket, httpfw.MaxBody(maxTicketBody))
	p.routes = rt
	return p, nil
}

// Routes is the route table: the ticket route. Pass it among the tables of httpfw.NewServer.
func (p *PushListeners) Routes() *httpfw.Routes { return p.routes }

// TicketPath is the path of the ticket route: {prefix}/push/ticket.
func (p *PushListeners) TicketPath() string { return p.prefix + "/push/ticket" }

// Enabled reports whether the module has a gateway. Without one [PushListeners.Listener] renders
// nothing and the components that can use the gateway use their stream.
func (p *PushListeners) Enabled() bool { return p.mod.pushGateway != "" }

// Props is the kit's props of a listener with id that follows topics and, when one arrives, fetches
// refresh (a local path; "" for a listener that only dispatches its event). ok is false when the
// module has no gateway.
func (p *PushListeners) Props(id, refresh string, topics ...string) (props kit.PushListenerProps, ok bool) {
	if !p.Enabled() {
		return kit.PushListenerProps{}, false
	}
	return kit.PushListenerProps{
		ID: id, Gateway: p.mod.pushGateway, Topics: topics, TicketURL: p.TicketPath(), Refresh: refresh,
		AllowLoopback: p.mod.pushLoopback,
	}, true
}

// Listener is the element for a page: it follows topics and fetches refresh when a push arrives
// (the page's own path is the usual one: a page handler answers a Datastar request with the page
// fragment). It renders nothing when the module has no gateway. The topics are the server's choice
// for this reader; the ticket route still checks each against the declared rules.
func (p *PushListeners) Listener(id, refresh string, topics ...string) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		props, ok := p.Props(id, refresh, topics...)
		if !ok {
			return nil
		}
		return kit.PushListener(props).Render(ctx, w)
	})
}

// gatewayMode is the three values a component in gateway mode needs besides its topic and its
// refresh path: the gateway, the ticket route, and whether the gateway is a loopback one (the
// component's AllowLoopback). ok is false when p is nil or the module has no gateway.
func (p *PushListeners) gatewayMode() (gateway, ticketPath string, loopback, ok bool) {
	if p == nil || !p.Enabled() {
		return "", "", false, false
	}
	return p.mod.pushGateway, p.TicketPath(), p.mod.pushLoopback, true
}

// ticketRequest is the ticket route's body.
type ticketRequest struct {
	Topics []string `json:"topics"`
}

// ticketAnswer is the ticket route's answer.
type ticketAnswer struct {
	Ticket string `json:"ticket"`
}

// serveTicket mints a ticket for the topics the caller may subscribe to (contract section 21 rule
// 4). The push module's Ticket applies no rule (it grants to whoever holds the ticket), so the
// declared rules are applied here, for the request's Context, before anything is minted: one topic
// the caller is not allowed refuses the whole request. A topic is a concrete topic of this
// application, never a pattern.
func (p *PushListeners) serveTicket(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	body, err := httpfw.DecodeJSON[ticketRequest](r)
	if err != nil {
		return err
	}
	if len(body.Topics) == 0 || len(body.Topics) > push.MaxTicketTopics {
		return httpfw.Validation(fmt.Sprintf("A ticket is for 1 to %d topics.", push.MaxTicketTopics))
	}
	app := p.pushes.Application()
	for _, topic := range body.Topics {
		if push.CheckTopic(topic) != nil || !strings.HasPrefix(topic, app+":") {
			return httpfw.Validation("A topic is not a push topic of this application.")
		}
	}
	rules := p.pushes.Rules()
	for _, topic := range body.Topics {
		if !allowedBy(rules, cx, topic) {
			return httpfw.Forbidden("TOPIC_FORBIDDEN", "You may not follow one of these topics.")
		}
	}
	ticket, err := p.pushes.Ticket(cx, body.Topics...)
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	return httpfw.JSON(w, http.StatusOK, ticketAnswer{Ticket: ticket})
}

// allowedBy reports whether one of the declared rules lets cx subscribe to topic.
func allowedBy(rules []push.Rule, cx fw.Context, topic string) bool {
	for _, rule := range rules {
		if rule.Allows(cx, topic) {
			return true
		}
	}
	return false
}
