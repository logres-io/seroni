// Package module is the framework adapter of the HTTP client: clients are registered in code with
// their base URL (from the application's own declared settings) and policy (timeouts, size limit,
// retry, authentication, circuit breaker). The adapter owns the shared engine, closes it at
// shutdown, records the client metrics, registers informational circuit-breaker health checks and
// gives a client that sends the context's correlation id.
//
//	d := module.Declare(app)                                       // in main
//	clients, err := module.Build(ctx, b, d)                        // in build
//	_, err = clients.Register("billing", billingURL,
//		httpclient.RequestTimeout(10*time.Second),
//		httpclient.WithAuth(httpclient.Bearer(token)))
//	billing, err := clients.For("billing", cx)
//
// The engine setting http-client.max-connections-per-host is configuration (default 50, 1 to
// 1000). The Java engine's http-client.event-loops has no counterpart in Go and is not declared, so
// giving it fails start-up as an unknown key naming the real one.
package module

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/metrics"
)

// ModuleID is the adapter's module id; it claims the component of the same name.
const ModuleID = "http-client"

// CorrelationHeader is the header [Clients.For] sets from the context.
const CorrelationHeader = "X-Correlation-Id"

var maxConnsSetting = config.Int("http-client.max-connections-per-host",
	"Pooled connections per host of the HTTP client engine, 1 to 1000.").WithDefault(50).Checked(config.Between(1, 1000))

// Declared is the adapter's declaration, from [Declare].
type Declared struct {
	maxConns config.Handle[int]
}

// Declare declares the module: it claims the component http-client (a misspelt key under it fails
// start-up) and declares http-client.max-connections-per-host.
func Declare(app *fw.App) *Declared {
	d := app.Module(ModuleID)
	d.ClaimComponent("http-client")
	return &Declared{
		maxConns: config.Declare(d, maxConnsSetting),
	}
}

// Clients are the registered outbound HTTP clients of an application, sharing one engine.
type Clients struct {
	engine  *httpclient.Engine
	metrics *clientMetrics
	boot    *fw.Boot

	mu      sync.Mutex
	clients map[string]*httpclient.Service
	order   []string
	watched map[string]bool
}

// Build makes the shared engine (closed at shutdown) and returns an empty [Clients] registry ready
// for [Clients.Register].
func Build(_ context.Context, b *fw.Boot, d *Declared) (*Clients, error) {
	m, err := newClientMetrics(b.Metrics(), b.Logger(ModuleID))
	if err != nil {
		return nil, err
	}
	engine, err := httpclient.NewEngine(httpclient.MaxConnectionsPerHost(d.maxConns.Get(b)),
		httpclient.WithClock(b.Clock()), httpclient.WithLogger(b.Logger(ModuleID)))
	if err != nil {
		return nil, &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: maxConnsSetting.Key(), Message: err.Error()}}}
	}
	b.OnShutdown("http-client", func(context.Context) error { engine.Close(); return nil })
	return &Clients{
		engine:  engine,
		metrics: m,
		boot:    b,
		clients: map[string]*httpclient.Service{},
		watched: map[string]bool{},
	}, nil
}

// Create builds a [Clients] registry outside an application (for tests and standalone tools) over
// the given engine and metrics registry. A nil registry uses a noop registry.
func Create(engine *httpclient.Engine, reg *metrics.Registry) (*Clients, error) {
	if engine == nil {
		return nil, errors.New("httpclient/module: engine is nil")
	}
	if reg == nil {
		var err error
		reg, err = metrics.NewRegistry(metrics.Noop())
		if err != nil {
			return nil, err
		}
	}
	m, err := newClientMetrics(reg, slog.New(slog.DiscardHandler))
	if err != nil {
		return nil, err
	}
	return &Clients{
		engine:  engine,
		metrics: m,
		clients: map[string]*httpclient.Service{},
		watched: map[string]bool{},
	}, nil
}

func (c *Clients) newService(name string, baseURL *url.URL, opts ...httpclient.ServiceOption) (*httpclient.Service, error) {
	all := append([]httpclient.ServiceOption{httpclient.CircuitBreaker(httpclient.DefaultCircuitBreaker())}, opts...)
	return c.engine.Service(name, baseURL, append(all, httpclient.WithObserver(c.metrics), httpclient.WithCircuitObserver(c.metrics))...)
}

// watchLocked gives a client with a breaker its metrics series and its informational health check
// http-client:<name>: UP when CLOSED, DOWN with "circuit open" or "circuit half-open" otherwise. It
// is never critical (resilience contract section 1.7). Caller must hold c.mu.
func (c *Clients) watchLocked(name string, s *httpclient.Service) {
	circuit := s.Circuit()
	if !circuit.Enabled() {
		return
	}
	c.metrics.track(name)
	if c.boot == nil || c.watched[name] {
		return
	}
	c.watched[name] = true
	c.boot.Health("http-client:"+name, fw.Informational, func(context.Context) error {
		c.mu.Lock()
		cur := c.clients[name]
		c.mu.Unlock()
		if cur == nil || !cur.Circuit().Enabled() {
			return nil
		}
		switch cur.Circuit().State() {
		case httpclient.CircuitOpen:
			return errors.New("circuit open")
		case httpclient.CircuitHalfOpen:
			return errors.New("circuit half-open")
		case httpclient.CircuitClosed:
		}
		return nil
	})
}

// Get returns the named client, or an error naming the known ones.
func (c *Clients) Get(name string) (*httpclient.Service, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if s, ok := c.clients[name]; ok {
		return s, nil
	}
	return nil, fmt.Errorf("no service client named '%s'; known: %s", name, strings.Join(c.order, ", "))
}

// For returns the named client with X-Correlation-Id set to the context's correlation id on every
// request (only that: the client id is not sent to other services).
func (c *Clients) For(name string, cx fw.Context) (*httpclient.Service, error) {
	s, err := c.Get(name)
	if err != nil {
		return nil, err
	}
	return s.WithHeaders(map[string]string{CorrelationHeader: cx.Correlation().String()})
}

// Register adds a client built in code. It gets the default circuit breaker unless the options say
// otherwise (httpclient.CircuitBreaker, httpclient.NoCircuitBreaker). The adapter's metrics
// observers are set after the options given.
func (c *Clients) Register(name string, baseURL *url.URL, opts ...httpclient.ServiceOption) (*httpclient.Service, error) {
	c.mu.Lock()
	_, exists := c.clients[name]
	c.mu.Unlock()
	if exists {
		return nil, fmt.Errorf("service client '%s' already exists", name)
	}
	s, err := c.newService(name, baseURL, opts...)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.clients[name]; exists {
		return nil, fmt.Errorf("service client '%s' already exists", name)
	}
	c.clients[name] = s
	c.order = append(c.order, name)
	c.watchLocked(name, s)
	return s, nil
}

// Replace adds a client built in code, or atomically swaps an existing client of that name for a
// new one (for example when a service's endpoint or credentials changed).
func (c *Clients) Replace(name string, baseURL *url.URL, opts ...httpclient.ServiceOption) (*httpclient.Service, error) {
	s, err := c.newService(name, baseURL, opts...)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.clients[name]; !exists {
		c.order = append(c.order, name)
	}
	c.clients[name] = s
	c.watchLocked(name, s)
	return s, nil
}

// Unregister removes a registered client. Calls already in flight finish normally and the shared
// engine is untouched. It returns true when a client was removed, false when none existed by that
// name.
func (c *Clients) Unregister(name string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.clients[name]; !exists {
		return false
	}
	delete(c.clients, name)
	c.order = slices.DeleteFunc(c.order, func(n string) bool { return n == name })
	return true
}

// Names lists the clients, in the order they were registered.
func (c *Clients) Names() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.order)
}

// clientMetrics records fw_http_client_requests_total and fw_http_client_request_duration_seconds,
// one observation per attempt, and the circuit breaker's series: fw_http_client_circuit_state,
// fw_http_client_circuit_opened_total and fw_http_client_circuit_rejected_total. A refused attempt
// is not an attempt, so it is not in the first two.
type clientMetrics struct {
	requests  *metrics.Counter
	durations *metrics.Timer
	state     *metrics.Gauge
	opened    *metrics.Counter
	rejected  *metrics.Counter
	log       *slog.Logger
}

func newClientMetrics(r *metrics.Registry, log *slog.Logger) (*clientMetrics, error) {
	req, err := r.Counter("fw_http_client_requests_total",
		"Outgoing HTTP attempts by service, method and outcome (status, or failure kind).", "service", "method", "outcome")
	if err != nil {
		return nil, err
	}
	dur, err := r.Timer("fw_http_client_request_duration_seconds",
		"Outgoing HTTP attempt duration by service and method.", "service", "method")
	if err != nil {
		return nil, err
	}
	state, err := r.Gauge("fw_http_client_circuit_state",
		"Circuit breaker state by service: 0 closed, 1 open, 2 half-open.", "service")
	if err != nil {
		return nil, err
	}
	opened, err := r.Counter("fw_http_client_circuit_opened_total",
		"Transitions of a service's circuit breaker to open.", "service")
	if err != nil {
		return nil, err
	}
	rejected, err := r.Counter("fw_http_client_circuit_rejected_total",
		"Attempts refused by a service's circuit breaker.", "service")
	if err != nil {
		return nil, err
	}
	return &clientMetrics{requests: req, durations: dur, state: state, opened: opened, rejected: rejected, log: log}, nil
}

// track creates a breaker's series at 0, so they exist before the first change.
func (m *clientMetrics) track(service string) {
	m.state.With(service).Set(0)
	m.opened.With(service).Add(0)
	m.rejected.With(service).Add(0)
}

// Attempted implements httpclient.Observer.
func (m *clientMetrics) Attempted(a httpclient.Attempt) {
	outcome := strconv.Itoa(a.Status)
	if a.Failure != 0 {
		outcome = a.Failure.String()
	}
	m.requests.With(a.Service, a.Method, outcome).Inc()
	m.durations.With(a.Service, a.Method).Record(a.Took)
}

// CircuitChanged implements httpclient.CircuitObserver.
func (m *clientMetrics) CircuitChanged(c httpclient.CircuitChange) {
	m.state.With(c.Service).Set(float64(c.To))
	switch c.To {
	case httpclient.CircuitOpen:
		m.opened.With(c.Service).Inc()
		m.log.Warn("circuit opened", slog.String("service", c.Service), slog.Int("window_attempts", c.Attempts),
			slog.Int("window_failures", c.Failures), slog.Duration("open_for", c.OpenFor), slog.String("from", c.From.String()))
	case httpclient.CircuitClosed:
		m.log.Info("circuit closed", slog.String("service", c.Service), slog.Bool("reset", c.Reset))
	case httpclient.CircuitHalfOpen:
		m.log.Debug("circuit half-open", slog.String("service", c.Service))
	}
}

// CircuitRefused implements httpclient.CircuitObserver.
func (m *clientMetrics) CircuitRefused(service string) { m.rejected.With(service).Inc() }
