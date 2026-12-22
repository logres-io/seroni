package logres

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/trace"
)

const (
	jobIDHeader        = "X-Dispatch-Job-Id"
	eventTypeHeader    = "X-Event-Type"
	clientHeader       = "X-Logres-Client"
	legacyClientHeader = "X-FlowCatalyst-Client"
	outcomeHeader      = "FlowCatalyst-Outcome"
	noPrincipal        = "the application's service principal is not available"
)

var (
	jobIDRe       = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
	eventTypeRe   = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,255}$`)
	clientRe      = regexp.MustCompile(`^([A-Za-z0-9._-]{1,100}):([A-Za-z0-9._-]{1,100})$`)
	correlationRe = regexp.MustCompile(`^[\x21-\x7E]{1,200}$`)
)

func unavailable(msg string) error {
	return httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", msg)
}

// receiverDeps is what both receivers share.
type receiverDeps struct {
	recv      *Receivers
	gate      gate
	app       fw.ApplicationCode
	principal func(ctx context.Context) (fw.PrincipalID, error)
	ready     *atomic.Bool
	log       *slog.Logger
	route     string
	// place puts a run's Context on the active span and on the log lines of ctx (fw.Boot's
	// PlaceContext); nil in a receiver built without one.
	place func(ctx context.Context, cx fw.Context) context.Context
}

func (d *receiverDeps) placed(ctx context.Context, cx fw.Context) context.Context {
	if d.place == nil {
		return ctx
	}
	return d.place(ctx, cx)
}

// refuse checks the signature and bearer gate; a refusal is the 401 envelope, logged with the
// failure code and the framework's correlation id, never a header value or a secret.
func (d *receiverDeps) refuse(r *http.Request, body func() ([]byte, error)) error {
	f, err := d.gate.verify(r.Header, body)
	if err != nil {
		return err
	}
	if f != "" {
		d.log.WarnContext(r.Context(), "logres: refused a delivery that could not be authenticated",
			slog.String("route", d.route), slog.String("reason", string(f)), correlation(httpfw.CorrelationID(r)))
		return httpfw.NewError(http.StatusUnauthorized, "UNAUTHENTICATED", "the delivery could not be authenticated", httpfw.Detail{Key: "reason", Value: string(f)})
	}
	if d.gate.proves(r.Header) {
		httpfw.TrustCaller(r) // the platform sent it: a trace the producer keeps is kept here too
	}
	return nil
}

// bodyOnce reads the request body once, however often it is asked for.
func bodyOnce(r *http.Request) func() ([]byte, error) {
	var (
		once sync.Once
		b    []byte
		err  error
	)
	return func() ([]byte, error) {
		once.Do(func() { b, err = httpfw.ReadBody(r) })
		return b, err
	}
}

// dispatchReceiver is POST {prefix}/dispatch or POST {prefix}/dispatch/{endpoint}.
type dispatchReceiver struct {
	receiverDeps
	endpoint string
	timeout  time.Duration
	inFlight *sync.WaitGroup
}

func (d *dispatchReceiver) handle(w http.ResponseWriter, r *http.Request) error {
	if !d.ready.Load() {
		return unavailable("the receivers are not ready")
	}
	body := bodyOnce(r)
	if err := d.refuse(r, body); err != nil {
		return err
	}
	jobID, okJob := single(r, jobIDHeader, jobIDRe)
	eventType, okType := single(r, eventTypeHeader, eventTypeRe)
	if !okJob || !okType {
		return httpfw.Validation("the " + jobIDHeader + " and " + eventTypeHeader + " headers are required and must be well formed")
	}
	var client DeliveryClient
	clientVals := r.Header.Values(clientHeader)
	if len(clientVals) == 0 {
		clientVals = r.Header.Values(legacyClientHeader)
	}
	if len(clientVals) > 0 {
		var m []string
		if len(clientVals) == 1 {
			m = clientRe.FindStringSubmatch(clientVals[0])
		}
		if m == nil {
			return httpfw.Validation("the " + clientHeader + " header must be {id}:{code}")
		}
		code, err := fw.ParseClientID(m[2])
		if err != nil {
			return httpfw.Validation("the " + clientHeader + " header must be {id}:{code}")
		}
		client = DeliveryClient{ID: m[1], Code: code}
	}
	raw, err := body() // the same bytes the gate verified, or (unsigned) read now: never re-read
	if err != nil {
		return err
	}
	meta, data, hasData, envelopeClient, merr := parseDelivery(jobID, eventType, client, raw)
	if merr != "" {
		return httpfw.Validation("the dispatch envelope is malformed: " + merr)
	}
	// the signature covers the envelope's clientCode but not the client header: when they disagree
	// the header was not what the platform sent, so the job is refused for good, before any handler
	if envelopeClient != "" && !client.IsZero() && envelopeClient != client.Code.String() {
		d.log.WarnContext(r.Context(), "logres: refused a dispatch job: its client header and its signed envelope name different clients",
			slog.String("job_id", jobID), slog.String("event_type", eventType), slog.String("header", clientHeader),
			slog.String("header_client", client.Code.String()), correlation(httpfw.CorrelationID(r)))
		return httpfw.NewError(http.StatusBadRequest, "CLIENT_MISMATCH",
			"the "+clientHeader+" header and the envelope's clientCode name different clients")
	}
	h := d.recv.dispatchHandlerFor(d.endpoint, eventType)
	if h == nil {
		d.log.WarnContext(r.Context(), "logres: no dispatch handler for the event type; the job is rejected",
			slog.String("job_id", jobID), slog.String("event_type", eventType), slog.String("route", d.route))
		return reject(w, Reject{Reason: "no handler for " + eventType})
	}
	// never run a handler without the application's service principal (owner ruling 2026-10-12)
	principal, err := d.principal(r.Context())
	if err != nil {
		d.log.ErrorContext(r.Context(), "logres: a dispatch job was not run: "+noPrincipal+"; answered 503, the platform retries",
			append([]any{slog.String("job_id", jobID), slog.String("event_type", eventType)}, errlog.Args(err)...)...)
		return unavailable(noPrincipal)
	}
	clientID := PlatformClientID
	if !client.IsZero() {
		clientID = client.Code
	}
	cx, err := deliveryContext(clientID, principal, d.app, meta.CorrelationID, jobID)
	if err != nil {
		d.log.ErrorContext(r.Context(), "logres: a dispatch job was not run: its context cannot be made; answered 503, the platform retries",
			append([]any{slog.String("job_id", jobID), slog.String("event_type", eventType)}, errlog.Args(err)...)...)
		return unavailable("the handler failed")
	}
	// the client lifecycle's gate (tenant-lifecycle contract section 8): a held client's delivery is
	// deferred and a closed client's acknowledged, before the handler
	if g := d.recv.clientGate(); g != nil && clientID != PlatformClientID && !g.exempt(d.endpoint, eventType) {
		res, err := g.admit(d.placed(r.Context(), cx), cx)
		if err != nil {
			d.log.ErrorContext(r.Context(), "logres: a dispatch job was not run: the client's state could not be read; answered 503, the platform retries",
				append([]any{slog.String("job_id", jobID), slog.String("event_type", eventType)}, errlog.Args(err)...)...)
			return unavailable("the client's state could not be read")
		}
		if res != nil {
			return d.respond(r.Context(), w, meta, handlerOutcome{result: res})
		}
	}
	return d.run(w, r, h, cx, meta, data, hasData)
}

func single(r *http.Request, name string, re *regexp.Regexp) (string, bool) {
	vs := r.Header.Values(name)
	if len(vs) != 1 || !re.MatchString(vs[0]) {
		return "", false
	}
	return vs[0], true
}

// deliveryContext is the context of a receiver run (flowcatalyst contract section 4b): the
// application's service principal acts; the delivered message (the dispatch job, or the
// scheduled-job instance) is the cause and the execution; no permissions.
func deliveryContext(client fw.ClientID, principal fw.PrincipalID, app fw.ApplicationCode, correlation fw.CorrelationID, causation string) (fw.Context, error) {
	cx, err := fw.NewContext(client, correlation)
	if err != nil {
		return fw.Context{}, err
	}
	cause, err := fw.ParseCausationID(causation)
	if err != nil {
		return fw.Context{}, err
	}
	exec, err := fw.ParseExecutionID(causation)
	if err != nil {
		return fw.Context{}, err
	}
	return cx.WithPrincipalOfKind(principal, fw.PrincipalService).WithApplication(app).WithCausation(cause).WithExecution(exec), nil
}

// correlation is the framework's correlation id as a log field.
func correlation(id fw.CorrelationID) slog.Attr { return slog.String("correlation_id", id.String()) }

// delivery is the fields that name a delivery on a log line.
func delivery(meta DeliveryMeta) []any {
	return []any{slog.String("job_id", meta.JobID), slog.String("event_type", meta.EventType), correlation(meta.CorrelationID)}
}

type handlerOutcome struct {
	result DispatchResult
	err    error
}

func (d *dispatchReceiver) run(w http.ResponseWriter, r *http.Request, h *dispatchHandler, cx fw.Context, meta DeliveryMeta, data jsontext.Value, hasData bool) error {
	// the handler is not cancelled when the platform hangs up: only its timeout ends it
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	// the Context goes on the request's span and the log lines; the handler is a CONSUMER span
	// inside it (tracing contract section 6.1)
	ctx, span := trace.StartKind(d.placed(ctx, cx), trace.Consumer, h.span,
		trace.String("fw.dispatch.job_id", meta.JobID), trace.String("fw.dispatch.event_type", meta.EventType))
	done := make(chan handlerOutcome, 1)
	d.inFlight.Go(func() {
		defer cancel()
		var out handlerOutcome
		defer func() { endDispatch(span, out) }()
		func() {
			defer func() {
				if p := recover(); p != nil {
					d.log.ErrorContext(ctx, "logres: a dispatch handler panicked", append(delivery(meta), errlog.Args(errlog.Recovered(p))...)...)
					out = handlerOutcome{err: errors.New("the handler panicked")}
				}
			}()
			out.result, out.err = h.run(ctx, cx, meta, data, hasData)
		}()
		done <- out
	})
	// the deadline is a timer, not the context's: a handler that returns because its context was
	// cancelled must not be mistaken for one that finished in time
	timer := time.NewTimer(d.timeout)
	defer timer.Stop()
	select {
	case out := <-done:
		return d.respond(ctx, w, meta, out)
	case <-timer.C:
		cancel()
		span.FailWith("the handler did not finish in time", nil)
		span.End()
		d.log.ErrorContext(ctx, "logres: a dispatch handler did not finish in time; cancelled it and answered 503, the platform retries",
			append(delivery(meta), slog.Duration("timeout", d.timeout))...)
		return unavailable("the handler did not finish in time")
	}
}

// endDispatch records how a handler ended. A handler that returned an error or panicked is an
// error, named by the error's type and never by its text; an ack, a deferral and a rejection are
// outcomes.
func endDispatch(span *trace.Span, out handlerOutcome) {
	switch out.result.(type) {
	case Ack:
		span.SetAttr(trace.String("fw.dispatch.result", "ack"))
	case Defer:
		span.SetAttr(trace.String("fw.dispatch.result", "defer"))
	case Reject:
		span.SetAttr(trace.String("fw.dispatch.result", "reject"))
	}
	if out.err != nil {
		span.FailWith("the handler failed", out.err)
	}
	span.End()
}

func (d *dispatchReceiver) respond(ctx context.Context, w http.ResponseWriter, meta DeliveryMeta, out handlerOutcome) error {
	fail := func(why string) error {
		d.log.ErrorContext(ctx, "logres: a dispatch handler's answer cannot be used; answered 503, the platform retries",
			append(delivery(meta), slog.String("reason", why))...)
		return unavailable("the handler failed")
	}
	if out.err != nil {
		d.log.ErrorContext(ctx, "logres: a dispatch handler failed; answered 503, the platform retries",
			append(delivery(meta), errlog.Args(out.err)...)...)
		return unavailable("the handler failed")
	}
	switch res := out.result.(type) {
	case Ack:
		httpfw.Bytes(w, http.StatusOK, "application/json", []byte(`{"ack":true}`))
		return nil
	case Defer:
		secs, ok := deferSeconds(res.Delay)
		if !ok {
			return fail("returned an invalid deferral (a negative delay or over 2^32-1 seconds)")
		}
		httpfw.Bytes(w, http.StatusOK, "application/json", []byte(`{"ack":false,"delaySeconds":`+strconv.FormatInt(secs, 10)+`}`))
		return nil
	case Reject:
		if isBlank(res.Reason) {
			return fail("rejected without a reason")
		}
		return reject(w, res)
	case nil:
		return fail("returned no result")
	}
	return fail("returned a result of an unknown type")
}

// isBlank is Java's String.isBlank: empty or only white space as Character.isWhitespace has it
// (not the no-break spaces U+00A0, U+2007 and U+202F).
func isBlank(s string) bool {
	for _, r := range s {
		switch {
		case r == '\u00A0' || r == '\u2007' || r == '\u202F':
			return false
		case r >= 0x1C && r <= 0x1F, r == ' ', r >= '\t' && r <= '\r':
		case unicode.In(r, unicode.Zs, unicode.Zl, unicode.Zp):
		default:
			return false
		}
	}
	return true
}

// deferSeconds is the delay rounded up to whole seconds, 0 to 2^32-1.
func deferSeconds(d time.Duration) (int64, bool) {
	if d < 0 {
		return 0, false
	}
	secs := int64(d / time.Second)
	if d%time.Second > 0 {
		secs++
	}
	return secs, secs <= maxDeferSeconds
}

// reject is the 422 REJECTED answer: the reason cleaned and cut to 500 characters, and the outcome
// header the platform reads.
func reject(w http.ResponseWriter, r Reject) error {
	w.Header().Set(outcomeHeader, "reject")
	return httpfw.NewError(http.StatusUnprocessableEntity, "REJECTED", clean(r.Reason, maxReasonLength))
}

// parseDelivery reads the body: the platform's envelope when it is a JSON object whose id and type
// equal the headers, else the raw payload (data-only). A body shaped like an envelope but with
// duplicate keys or a bad field is malformed (the message), never a data-only payload. It also
// returns the envelope's clientCode ("" when absent, null or data-only).
func parseDelivery(jobID, eventType string, client DeliveryClient, body []byte) (DeliveryMeta, jsontext.Value, bool, string, string) {
	meta := DeliveryMeta{JobID: jobID, EventType: eventType, Client: client, Raw: bytes.Clone(body)}
	var shape map[string]jsontext.Value
	lenient := json.Unmarshal(body, &shape, jsontext.AllowDuplicateNames(true)) == nil
	if !lenient || textOf(shape["id"]) != jobID || textOf(shape["type"]) != eventType {
		meta.DataOnly = true
		meta.CorrelationID = fw.NewCorrelationID()
		var data jsontext.Value
		if err := json.Unmarshal(body, &data); err != nil {
			return meta, nil, false, "", ""
		}
		return meta, data, true, "", ""
	}
	var root map[string]jsontext.Value
	if err := json.Unmarshal(body, &root); err != nil {
		return meta, nil, false, "", "it has duplicate keys"
	}
	attempt, ok := positiveInt(root["attemptNumber"])
	if !ok {
		return meta, nil, false, "", "attemptNumber must be a positive integer"
	}
	meta.Attempt = attempt
	var err string
	if meta.Source, err = optionalString(root, "source"); err != "" {
		return meta, nil, false, "", err
	}
	if meta.Subject, err = optionalString(root, "subject"); err != "" {
		return meta, nil, false, "", err
	}
	if meta.MessageGroup, err = optionalString(root, "messageGroup"); err != "" {
		return meta, nil, false, "", err
	}
	correlation, err := optionalString(root, "correlationId")
	if err != "" {
		return meta, nil, false, "", err
	}
	if _, err = optionalString(root, "clientId"); err != "" {
		return meta, nil, false, "", err
	}
	clientCode, err := optionalString(root, "clientCode")
	if err != "" {
		return meta, nil, false, "", err
	}
	if meta.ContextData, err = contextData(root); err != "" {
		return meta, nil, false, "", err
	}
	meta.CorrelationID = correlationOf(correlation)
	data, hasData := root["data"]
	return meta, data, hasData, clientCode, ""
}

func correlationOf(c string) fw.CorrelationID {
	if correlationRe.MatchString(c) {
		if id, err := fw.ParseCorrelationID(c); err == nil {
			return id
		}
	}
	return fw.NewCorrelationID()
}

// textOf is the string a JSON value holds, "" when it is not a string.
func textOf(v jsontext.Value) string {
	if v.Kind() != '"' {
		return ""
	}
	var s string
	if json.Unmarshal(v, &s) != nil {
		return ""
	}
	return s
}

// positiveInt reads a JSON integer (no fraction or exponent) from 1 to 2^31-1.
func positiveInt(v jsontext.Value) (int, bool) {
	if v.Kind() != '0' {
		return 0, false
	}
	n, err := strconv.ParseInt(string(v), 10, 32)
	if err != nil || n < 1 {
		return 0, false
	}
	return int(n), true
}

// contextData reads the envelope's optional contextData (flowcatalyst contract section 4a, "Context
// data"): absent or null is none; otherwise an array of objects, each with a string key and a string
// value (other members of an entry are ignored, so the platform may add some). Anything else is the
// error, which refuses the delivery as a bad source or subject does.
func contextData(root map[string]jsontext.Value) ([]ContextEntry, string) {
	const malformed = "contextData must be an array of objects with a string key and a string value"
	v, present := root["contextData"]
	if !present || v.Kind() == 'n' {
		return nil, ""
	}
	var items []jsontext.Value
	if v.Kind() != '[' || json.Unmarshal(v, &items) != nil {
		return nil, malformed
	}
	var out []ContextEntry
	for _, item := range items {
		var entry map[string]jsontext.Value
		if item.Kind() != '{' || json.Unmarshal(item, &entry) != nil {
			return nil, malformed
		}
		key, value := entry["key"], entry["value"]
		if key.Kind() != '"' || value.Kind() != '"' {
			return nil, malformed
		}
		out = append(out, ContextEntry{Key: textOf(key), Value: textOf(value)})
	}
	return out, ""
}

// optionalString reads an optional string member: absent or null is "", anything else not a string
// is the error.
func optionalString(root map[string]jsontext.Value, field string) (string, string) {
	v, present := root[field]
	if !present || v.Kind() == 'n' {
		return "", ""
	}
	if v.Kind() != '"' {
		return "", field + " must be a string"
	}
	return textOf(v), ""
}
