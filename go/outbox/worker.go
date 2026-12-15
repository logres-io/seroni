// Package outbox is the production-grade standalone PostgreSQL outbox and dispatch delivery worker
// (docs/contracts/standalone.md section 2).
//
// It operates directly on the shared outbox_messages table using PostgreSQL FOR UPDATE SKIP LOCKED,
// enabling multi-replica delivery of durable timers, dispatch jobs, long-running operations, durable
// workflows, in-process event listeners, audit drains, and standalone SMTP mail with PostgreSQL
// alone — without requiring the FlowCatalyst platform.
//
// Never run this worker against the same outbox_messages table as the platform's outbox processor.
package outbox

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"sync"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
)

const (
	// ModuleID is the worker's module identifier.
	ModuleID = "outbox-worker"
	// LoopName is the background polling loop name (health check background:outbox-worker).
	LoopName = "outbox-worker"
	// RecoveryLoopName is the stuck-lease recovery loop name.
	RecoveryLoopName = "outbox-recovery"
	// PruneLoopName is the completed-row retention pruning loop name.
	PruneLoopName = "outbox-prune"
	// TargetHost is the RFC 2606 non-routable host used for standalone dispatch targets.
	TargetHost = "standalone.invalid"
	// LocalPrincipal is the service principal id used for standalone outbox deliveries.
	LocalPrincipal = "svc_outbox_worker"

	rowTypeDispatchJob = "DISPATCH_JOB"
	rowTypeEvent       = "EVENT"
	rowTypeAuditLog    = "AUDIT_LOG"
	rowTypeMail        = "MAIL"
)

var workerPrincipal = fw.MustPrincipalID(LocalPrincipal)

// DispatchResult is the closed outcome of a [DispatchHandler]: [Ack], [Defer], or [Reject].
//
//sumtype:decl
type DispatchResult interface{ dispatchResult() }

// Ack marks the dispatch job handled (status 1).
type Ack struct{}

// Defer returns the job to pending (status 0) scheduled for now + Delay.
type Defer struct {
	Delay  time.Duration
	Reason string
}

// Reject dead-letters the job (status 2) without retrying.
type Reject struct {
	Reason string
}

func (Ack) dispatchResult()    {}
func (Defer) dispatchResult()  {}
func (Reject) dispatchResult() {}

// ContextDatum is a key/value pair carried on a dispatch job or event.
type ContextDatum struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// DispatchDelivery is a claimed DISPATCH_JOB outbox row handed to a [DispatchHandler].
type DispatchDelivery struct {
	ID            string
	Code          string
	TargetURL     string
	Payload       string
	CorrelationID string
	ClientCode    string
	MessageGroup  string
	ContextData   []ContextDatum
	RetryCount    int
}

// EventDelivery is a claimed EVENT outbox row handed to an [EventHandler].
type EventDelivery struct {
	ID            string
	Type          string
	Subject       string
	Source        string
	Time          time.Time
	Data          string
	CorrelationID string
	CausationID   string
	ClientCode    string
	MessageGroup  string
	ContextData   []ContextDatum
}

// AuditDelivery is a claimed AUDIT_LOG outbox row handed to an [AuditHandler].
type AuditDelivery struct {
	ID          string
	EntityType  string
	EntityID    string
	Operation   string
	Payload     string
	PrincipalID string
	ClientCode  string
	PerformedAt time.Time
}

// DispatchHandler handles a dispatch job delivered to a named endpoint.
type DispatchHandler func(ctx context.Context, cx fw.Context, d DispatchDelivery) (DispatchResult, error)

// EventHandler handles an emitted domain event in process.
type EventHandler func(ctx context.Context, cx fw.Context, e EventDelivery) error

// AuditHandler handles an audit log row written by a use case.
type AuditHandler func(ctx context.Context, cx fw.Context, a AuditDelivery) error

// MailHandler handles a MAIL outbox row's JSON payload.
type MailHandler func(ctx context.Context, rawJSON string) error

// Option configures a [Worker].
type Option func(*options)

type options struct {
	pollInterval     time.Duration
	batchSize        int
	concurrency      int
	lease            time.Duration
	recoveryInterval time.Duration
	baseBackoff      time.Duration
	maxBackoff       time.Duration
	maxRetries       int
	retention        time.Duration
	pruneInterval    time.Duration
	disableLoops     bool
}

func defaultOptions() options {
	return options{
		pollInterval:     250 * time.Millisecond,
		batchSize:        16,
		concurrency:      4,
		lease:            5 * time.Minute,
		recoveryInterval: 30 * time.Second,
		baseBackoff:      5 * time.Second,
		maxBackoff:       5 * time.Minute,
		maxRetries:       10,
		retention:        7 * 24 * time.Hour,
		pruneInterval:    time.Hour,
	}
}

// PollInterval sets how frequently the worker polls for due rows (50ms to 1m; default 250ms).
func PollInterval(d time.Duration) Option { return func(o *options) { o.pollInterval = d } }

// BatchSize sets the maximum rows claimed per poll (1 to 256; default 16).
func BatchSize(n int) Option { return func(o *options) { o.batchSize = n } }

// Concurrency sets the maximum in-flight deliveries per replica (1 to 64; default 4).
func Concurrency(n int) Option { return func(o *options) { o.concurrency = n } }

// Lease sets how long a claimed status=9 row may stay in progress before recovery (default 5m).
func Lease(d time.Duration) Option { return func(o *options) { o.lease = d } }

// Backoff sets the exponential retry backoff base and ceiling (defaults 5s and 5m).
func Backoff(base, maxDelay time.Duration) Option {
	return func(o *options) { o.baseBackoff, o.maxBackoff = base, maxDelay }
}

// MaxRetries sets the maximum attempts before dead-lettering a transiently failing row (default 10).
func MaxRetries(n int) Option { return func(o *options) { o.maxRetries = n } }

// Retention sets how long handled (status=1) rows are kept before pruning (default 7d; 0 disables).
func Retention(d time.Duration) Option { return func(o *options) { o.retention = d } }

// WithoutLoops disables automatic background loops (for deterministic tests calling PollOnce).
func WithoutLoops() Option { return func(o *options) { o.disableLoops = true } }

type eventSubscription struct {
	pattern string
	handler EventHandler
}

// Worker claims and delivers outbox_messages rows directly from PostgreSQL.
type Worker struct {
	db         *database.DB
	clock      fw.Clock
	appName    string
	appCode    fw.ApplicationCode
	log        *slog.Logger
	deliveries *metrics.Counter
	opts       options

	mu               sync.RWMutex
	dispatchHandlers map[string]DispatchHandler
	eventHandlers    []eventSubscription
	auditHandler     AuditHandler
	mailHandler      MailHandler
}

// Build constructs a standalone PostgreSQL outbox worker and registers its background loops
// (unless [WithoutLoops] is passed).
func Build(b *fw.Boot, outbox *usecase.Declared, db *database.DB, opts ...Option) (*Worker, error) {
	o := defaultOptions()
	for _, fn := range opts {
		if fn != nil {
			fn(&o)
		}
	}
	var problems []fw.Problem
	bad := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	if outbox == nil {
		bad("", "outbox.Build requires the outbox declaration (usecase.Declare)")
	}
	if db == nil {
		bad("", "outbox.Build requires the default database instance")
	}
	if o.pollInterval < 50*time.Millisecond || o.pollInterval > time.Minute {
		bad("pollInterval", "must be between 50ms and 1m")
	}
	if o.batchSize < 1 || o.batchSize > 256 {
		bad("batchSize", "must be between 1 and 256")
	}
	if o.concurrency < 1 || o.concurrency > 64 {
		bad("concurrency", "must be between 1 and 64")
	}
	if o.lease < 10*time.Second {
		bad("lease", "must be at least 10s")
	}
	if o.baseBackoff <= 0 || o.maxBackoff < o.baseBackoff {
		bad("backoff", "base must be positive and max >= base")
	}
	if o.maxRetries < 1 {
		bad("maxRetries", "must be at least 1")
	}
	if o.retention < 0 {
		bad("retention", "must not be negative")
	}
	counter, err := b.Metrics().Counter("fw_outbox_worker_deliveries_total",
		"Outbox rows processed by the standalone PostgreSQL worker.", "type", "outcome")
	if err != nil {
		bad("", err.Error())
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}

	var appCode fw.ApplicationCode
	if parsed, perr := fw.ParseApplicationCode(b.AppName()); perr == nil {
		appCode = parsed
	}
	w := &Worker{
		db:               db,
		clock:            b.Clock(),
		appName:          b.AppName(),
		appCode:          appCode,
		log:              b.Logger(ModuleID),
		deliveries:       counter,
		opts:             o,
		dispatchHandlers: map[string]DispatchHandler{},
	}

	if !o.disableLoops {
		b.Loop(LoopName, background.Options{Interval: o.pollInterval}, func(ctx context.Context, _ background.Tick) error {
			for ctx.Err() == nil {
				n, pollErr := w.PollOnce(ctx)
				if pollErr != nil {
					return pollErr
				}
				if n < w.opts.batchSize {
					return nil
				}
			}
			return nil
		})
		b.Loop(RecoveryLoopName, background.Options{Interval: o.recoveryInterval}, func(ctx context.Context, _ background.Tick) error {
			_, recErr := w.RecoverStuck(ctx)
			return recErr
		})
		if o.retention > 0 {
			b.Loop(PruneLoopName, background.Options{Interval: o.pruneInterval}, func(ctx context.Context, _ background.Tick) error {
				_, pruneErr := w.Prune(ctx)
				return pruneErr
			})
		}
	}
	return w, nil
}

// DispatchTarget returns the standalone dispatch URL for a named endpoint (or "" for the default
// endpoint). Pass this to use cases that schedule durable timers or dispatch jobs.
func (w *Worker) DispatchTarget(endpoint string) string {
	endpoint = strings.TrimSpace(endpoint)
	if endpoint == "" {
		return "http://" + TargetHost + "/dispatch"
	}
	return "http://" + TargetHost + "/dispatch/" + endpoint
}

// OnDispatch registers a handler for a named dispatch endpoint ("" for the default endpoint).
func (w *Worker) OnDispatch(endpoint string, h DispatchHandler) error {
	if h == nil {
		return errors.New("outbox: OnDispatch handler must not be nil")
	}
	endpoint = strings.TrimSpace(endpoint)
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, exists := w.dispatchHandlers[endpoint]; exists {
		return fmt.Errorf("outbox: dispatch endpoint %q is already registered", endpoint)
	}
	w.dispatchHandlers[endpoint] = h
	return nil
}

// ServeLongRuns connects longrun.Runs to the standalone PostgreSQL worker so long-running
// operations run in production without the platform. Refuses a Runs built with WithLocalDelivery.
func (w *Worker) ServeLongRuns(runs *longrun.Runs) error {
	if runs == nil {
		return errors.New("outbox: ServeLongRuns called with nil *longrun.Runs")
	}
	if runs.DeliversLocally() {
		return &fw.StartupError{Problems: []fw.Problem{{
			Module:  ModuleID,
			Key:     "ServeLongRuns",
			Message: "longrun was built with WithLocalDelivery; remove WithLocalDelivery when using outbox.Worker.ServeLongRuns",
		}}}
	}
	target := w.DispatchTarget(longrun.EndpointName)
	if err := runs.DeliverTo(w.appName, target); err != nil {
		return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: "ServeLongRuns", Message: err.Error()}}}
	}
	return w.OnDispatch(longrun.EndpointName, func(ctx context.Context, cx fw.Context, d DispatchDelivery) (DispatchResult, error) {
		var ld longrun.Delivery
		if err := json.Unmarshal([]byte(d.Payload), &ld); err != nil {
			return Reject{Reason: "malformed longrun delivery: " + err.Error()}, nil
		}
		out, err := runs.Deliver(ctx, cx, ld)
		if err != nil {
			return nil, err
		}
		if out.RetryIn > 0 {
			return Defer{Delay: out.RetryIn, Reason: "deferred by longrun"}, nil
		}
		return Ack{}, nil
	})
}

// ServeWorkflows connects workflow.Workflows to the standalone PostgreSQL worker so durable
// workflows run in production without the platform. Refuses a Workflows built with WithLocalDelivery.
func (w *Worker) ServeWorkflows(wf *workflow.Workflows) error {
	if wf == nil {
		return errors.New("outbox: ServeWorkflows called with nil *workflow.Workflows")
	}
	if wf.DeliversLocally() {
		return &fw.StartupError{Problems: []fw.Problem{{
			Module:  ModuleID,
			Key:     "ServeWorkflows",
			Message: "workflow was built with WithLocalDelivery; remove WithLocalDelivery when using outbox.Worker.ServeWorkflows",
		}}}
	}
	target := w.DispatchTarget(workflow.EndpointName)
	if err := wf.DeliverTo(w.appName, target); err != nil {
		return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: "ServeWorkflows", Message: err.Error()}}}
	}
	return w.OnDispatch(workflow.EndpointName, func(ctx context.Context, cx fw.Context, d DispatchDelivery) (DispatchResult, error) {
		var wd workflow.Delivery
		if err := json.Unmarshal([]byte(d.Payload), &wd); err != nil {
			return Reject{Reason: "malformed workflow delivery: " + err.Error()}, nil
		}
		out, err := wf.Deliver(ctx, cx, wd)
		if err != nil {
			return nil, err
		}
		if out.RetryIn > 0 {
			return Defer{Delay: out.RetryIn, Reason: "deferred by workflow"}, nil
		}
		return Ack{}, nil
	})
}

// OnEvent registers an in-process event handler. pattern is an exact event type code, a trailing
// wildcard prefix (e.g. "orders:*"), or "*".
func (w *Worker) OnEvent(pattern string, h EventHandler) error {
	if strings.TrimSpace(pattern) == "" || h == nil {
		return errors.New("outbox: OnEvent requires a non-empty pattern and handler")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.eventHandlers = append(w.eventHandlers, eventSubscription{pattern: pattern, handler: h})
	return nil
}

// OnAudit registers an optional handler for AUDIT_LOG rows. When unset, AUDIT_LOG rows are marked
// handled so outbox_messages does not grow unbounded.
func (w *Worker) OnAudit(h AuditHandler) error {
	if h == nil {
		return errors.New("outbox: OnAudit handler must not be nil")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.auditHandler != nil {
		return errors.New("outbox: audit handler is already registered")
	}
	w.auditHandler = h
	return nil
}

// OnMail registers a handler for MAIL rows. Until registered, MAIL rows are not claimed by this worker.
func (w *Worker) OnMail(h MailHandler) error {
	if h == nil {
		return errors.New("outbox: OnMail handler must not be nil")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.mailHandler != nil {
		return errors.New("outbox: mail handler is already registered")
	}
	w.mailHandler = h
	return nil
}

// ServeMail wires a mail.Mails instance configured with mail.DriverSMTP to this worker.
// With mail.DriverLog it is a no-op; with mail.DriverPlatform it returns a StartupError.
func (w *Worker) ServeMail(mails *mail.Mails) error {
	if mails == nil {
		return errors.New("outbox: ServeMail called with nil *mail.Mails")
	}
	switch mails.Driver() {
	case mail.DriverLog:
		return nil
	case mail.DriverSMTP:
		return w.OnMail(mails.DeliverOutboxItem)
	case mail.DriverPlatform:
		return &fw.StartupError{Problems: []fw.Problem{{
			Module:  ModuleID,
			Key:     "ServeMail",
			Message: "mail.driver is platform; ServeMail is for standalone SMTP delivery (mail.driver=smtp)",
		}}}
	default:
		return fmt.Errorf("outbox: unsupported mail driver %q", mails.Driver())
	}
}

type claimedRow struct {
	id           string
	rowType      string
	messageGroup string
	payload      string
	retryCount   int
	clientID     string
	claimedAt    time.Time
}

const claimSQL = `
WITH eligible AS (
	SELECT m.id, m.message_group, m.created_at
	  FROM outbox_messages m
	 WHERE m.status = 0
	   AND m.type = ANY($2)
	   AND m.updated_at <= $1
	   AND (
		   m.retry_count > 0
		   OR m.type <> 'DISPATCH_JOB'
		   OR NOT pg_input_is_valid(m.payload, 'jsonb')
		   OR NULLIF(m.payload::jsonb->>'scheduledFor', '') IS NULL
		   OR NOT pg_input_is_valid(m.payload::jsonb->>'scheduledFor', 'timestamptz')
		   OR (m.payload::jsonb->>'scheduledFor')::timestamptz <= $1
	   )
	   AND (
		   m.message_group IS NULL
		   OR m.message_group = ''
		   OR NOT EXISTS (
			   SELECT 1
				 FROM outbox_messages inflight
				WHERE inflight.status = 9
				  AND inflight.message_group = m.message_group
		   )
	   )
	 ORDER BY m.created_at, m.id
	 LIMIT $4
	 FOR UPDATE OF m SKIP LOCKED
),
candidate AS (
	SELECT id
	  FROM (
		  SELECT id,
				 created_at,
				 ROW_NUMBER() OVER (
					 PARTITION BY COALESCE(NULLIF(message_group, ''), id)
					 ORDER BY created_at, id
				 ) AS rn
			FROM eligible
	  ) ranked
	 WHERE rn = 1
	 ORDER BY created_at, id
	 LIMIT $3
)
UPDATE outbox_messages m
   SET status = 9, updated_at = $1
  FROM candidate c
 WHERE m.id = c.id
 RETURNING m.id, m.type, COALESCE(m.message_group, ''), m.payload, m.retry_count, COALESCE(m.client_id, ''), m.updated_at`

const (
	markHandledSQL    = `UPDATE outbox_messages SET status = 1, updated_at = $2, error_message = NULL WHERE id = $1 AND status = 9 AND updated_at = $3`
	markDeferSQL      = `UPDATE outbox_messages SET status = 0, updated_at = $2, error_message = $3 WHERE id = $1 AND status = 9 AND updated_at = $4`
	markRetrySQL      = `UPDATE outbox_messages SET status = 0, retry_count = retry_count + 1, updated_at = $2, error_message = $3 WHERE id = $1 AND status = 9 AND updated_at = $4`
	markDeadLetterSQL = `UPDATE outbox_messages SET status = 2, updated_at = $2, error_message = $3 WHERE id = $1 AND status = 9 AND updated_at = $4`
	recoverStuckSQL   = `UPDATE outbox_messages
		SET status = CASE WHEN retry_count + 1 >= $3 THEN 2 ELSE 0 END,
		    retry_count = LEAST(retry_count + 1, 32767),
		    updated_at = $1,
		    error_message = CASE WHEN retry_count + 1 >= $3 THEN 'lease expired (max retries exceeded)' ELSE 'lease expired' END
		WHERE status = 9 AND updated_at < $2`
	pruneHandledSQL = `DELETE FROM outbox_messages WHERE id IN (SELECT id FROM outbox_messages WHERE status = 1 AND updated_at < $1 ORDER BY updated_at LIMIT 1000 FOR UPDATE SKIP LOCKED)`
)

// PollOnce claims up to BatchSize due rows and delivers them with bounded Concurrency.
// Returns the number of rows claimed.
func (w *Worker) PollOnce(ctx context.Context) (int, error) {
	types := w.activeTypes()
	now := w.clock.Now().Truncate(time.Microsecond)
	scanLimit := min(1024, max(w.opts.batchSize*4, w.opts.batchSize))
	rows, err := w.db.Pool().Query(ctx, claimSQL, now, types, w.opts.batchSize, scanLimit)
	if err != nil {
		return 0, err
	}
	var batch []claimedRow
	for rows.Next() {
		var r claimedRow
		if scanErr := rows.Scan(&r.id, &r.rowType, &r.messageGroup, &r.payload, &r.retryCount, &r.clientID, &r.claimedAt); scanErr != nil {
			rows.Close()
			return 0, scanErr
		}
		batch = append(batch, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	rows.Close()
	if len(batch) == 0 {
		return 0, nil
	}

	if w.opts.concurrency == 1 || len(batch) == 1 {
		for _, r := range batch {
			w.processRow(ctx, r)
		}
		return len(batch), nil
	}

	sem := make(chan struct{}, w.opts.concurrency)
	var wg sync.WaitGroup
	for _, r := range batch {
		sem <- struct{}{}
		wg.Add(1)
		go func(row claimedRow) {
			defer func() {
				<-sem
				wg.Done()
			}()
			w.processRow(ctx, row)
		}(r)
	}
	wg.Wait()
	return len(batch), nil
}

// RecoverStuck resets claimed rows whose lease has expired back to pending (status 0),
// or dead-letters (status 2) rows that have exhausted MaxRetries.
func (w *Worker) RecoverStuck(ctx context.Context) (int64, error) {
	now := w.clock.Now().Truncate(time.Microsecond)
	cutoff := now.Add(-w.opts.lease)
	tag, err := w.db.Pool().Exec(ctx, recoverStuckSQL, now, cutoff, w.opts.maxRetries)
	if err != nil {
		return 0, err
	}
	n := tag.RowsAffected()
	if n > 0 {
		w.log.WarnContext(ctx, "outbox-worker: recovered or dead-lettered stuck in-progress rows", slog.Int64("count", n))
	}
	return n, nil
}

// Prune deletes up to 1000 handled rows older than Retention.
func (w *Worker) Prune(ctx context.Context) (int64, error) {
	if w.opts.retention <= 0 {
		return 0, nil
	}
	cutoff := w.clock.Now().Add(-w.opts.retention)
	tag, err := w.db.Pool().Exec(ctx, pruneHandledSQL, cutoff)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

func (w *Worker) activeTypes() []string {
	w.mu.RLock()
	hasMail := w.mailHandler != nil
	w.mu.RUnlock()
	types := []string{rowTypeDispatchJob, rowTypeEvent, rowTypeAuditLog}
	if hasMail {
		types = append(types, rowTypeMail)
	}
	return types
}

func (w *Worker) processRow(ctx context.Context, r claimedRow) {
	ctx, span := trace.StartKind(ctx, trace.Consumer, "outbox "+r.rowType,
		trace.String("fw.outbox.id", r.id),
		trace.String("fw.outbox.type", r.rowType))
	defer span.End()

	switch r.rowType {
	case rowTypeDispatchJob:
		w.handleDispatch(ctx, span, r)
	case rowTypeEvent:
		w.handleEvent(ctx, span, r)
	case rowTypeAuditLog:
		w.handleAudit(ctx, span, r)
	case rowTypeMail:
		w.handleMail(ctx, span, r)
	default:
		w.deadLetter(ctx, r, "unsupported outbox type: "+r.rowType)
	}
}

type dispatchItemJSON struct {
	Code          string         `json:"code"`
	TargetURL     string         `json:"targetUrl"`
	Payload       string         `json:"payload"`
	CorrelationID string         `json:"correlationId"`
	ClientCode    string         `json:"clientCode"`
	MessageGroup  string         `json:"messageGroup"`
	ScheduledFor  string         `json:"scheduledFor"`
	ExpiresAt     string         `json:"expiresAt"`
	ContextData   []ContextDatum `json:"contextData"`
}

func (w *Worker) handleDispatch(ctx context.Context, span *trace.Span, r claimedRow) {
	var it dispatchItemJSON
	if err := json.Unmarshal([]byte(r.payload), &it); err != nil {
		span.Fail(err)
		w.deadLetter(ctx, r, "malformed dispatch payload: "+err.Error())
		return
	}
	now := w.clock.Now()
	if it.ExpiresAt != "" {
		exp, err := time.Parse(time.RFC3339Nano, it.ExpiresAt)
		if err == nil && !now.Before(exp) {
			w.deadLetter(ctx, r, "EXPIRED")
			return
		}
	}

	endpoint := extractEndpoint(it.TargetURL)
	w.mu.RLock()
	h := w.dispatchHandlers[endpoint]
	w.mu.RUnlock()
	if h == nil {
		w.deadLetter(ctx, r, fmt.Sprintf("no handler registered for dispatch endpoint %q", endpoint))
		return
	}

	cx := w.buildContext(firstNonEmpty(it.ClientCode, r.clientID), it.CorrelationID, r.id)
	d := DispatchDelivery{
		ID:            r.id,
		Code:          it.Code,
		TargetURL:     it.TargetURL,
		Payload:       it.Payload,
		CorrelationID: it.CorrelationID,
		ClientCode:    it.ClientCode,
		MessageGroup:  firstNonEmpty(it.MessageGroup, r.messageGroup),
		ContextData:   it.ContextData,
		RetryCount:    r.retryCount,
	}
	res, err := h(fw.WithLogContext(ctx, cx), cx, d)
	if err != nil {
		span.Fail(err)
		w.retryOrDeadLetter(ctx, r, err.Error())
		return
	}
	switch v := res.(type) {
	case Ack, nil:
		w.complete(ctx, r)
	case Defer:
		delay := v.Delay
		if delay <= 0 {
			delay = w.opts.baseBackoff
		}
		w.deferRow(ctx, r, delay, v.Reason)
	case Reject:
		w.deadLetter(ctx, r, firstNonEmpty(v.Reason, "rejected"))
	}
}

type eventItemJSON struct {
	Type          string         `json:"type"`
	Subject       string         `json:"subject"`
	Source        string         `json:"source"`
	Time          string         `json:"time"`
	Data          string         `json:"data"`
	CorrelationID string         `json:"correlationId"`
	CausationID   string         `json:"causationId"`
	ClientCode    string         `json:"clientCode"`
	MessageGroup  string         `json:"messageGroup"`
	ContextData   []ContextDatum `json:"contextData"`
}

func (w *Worker) handleEvent(ctx context.Context, span *trace.Span, r claimedRow) {
	var it eventItemJSON
	if err := json.Unmarshal([]byte(r.payload), &it); err != nil {
		span.Fail(err)
		w.deadLetter(ctx, r, "malformed event payload: "+err.Error())
		return
	}
	w.mu.RLock()
	var matched []EventHandler
	for _, sub := range w.eventHandlers {
		if matchPattern(sub.pattern, it.Type) {
			matched = append(matched, sub.handler)
		}
	}
	w.mu.RUnlock()
	if len(matched) == 0 {
		w.complete(ctx, r)
		return
	}

	var eventTime time.Time
	if it.Time != "" {
		eventTime, _ = time.Parse(time.RFC3339Nano, it.Time)
	}
	cx := w.buildContext(firstNonEmpty(it.ClientCode, r.clientID), it.CorrelationID, r.id)
	ev := EventDelivery{
		ID:            r.id,
		Type:          it.Type,
		Subject:       it.Subject,
		Source:        it.Source,
		Time:          eventTime,
		Data:          it.Data,
		CorrelationID: it.CorrelationID,
		CausationID:   it.CausationID,
		ClientCode:    it.ClientCode,
		MessageGroup:  firstNonEmpty(it.MessageGroup, r.messageGroup),
		ContextData:   it.ContextData,
	}
	logCtx := fw.WithLogContext(ctx, cx)
	for _, h := range matched {
		if err := h(logCtx, cx, ev); err != nil {
			span.Fail(err)
			w.retryOrDeadLetter(ctx, r, err.Error())
			return
		}
	}
	w.complete(ctx, r)
}

type auditItemJSON struct {
	EntityType    string `json:"entityType"`
	EntityID      string `json:"entityId"`
	Operation     string `json:"operation"`
	OperationData string `json:"operationData"`
	PrincipalID   string `json:"principalId"`
	ClientCode    string `json:"clientCode"`
	PerformedAt   string `json:"performedAt"`
	CorrelationID string `json:"correlationId"`
}

func (w *Worker) handleAudit(ctx context.Context, span *trace.Span, r claimedRow) {
	w.mu.RLock()
	h := w.auditHandler
	w.mu.RUnlock()
	if h == nil {
		w.complete(ctx, r)
		return
	}
	var it auditItemJSON
	if err := json.Unmarshal([]byte(r.payload), &it); err != nil {
		span.Fail(err)
		w.deadLetter(ctx, r, "malformed audit payload: "+err.Error())
		return
	}
	var performed time.Time
	if it.PerformedAt != "" {
		performed, _ = time.Parse(time.RFC3339Nano, it.PerformedAt)
	}
	cx := w.buildContext(firstNonEmpty(it.ClientCode, r.clientID), it.CorrelationID, r.id)
	ad := AuditDelivery{
		ID:          r.id,
		EntityType:  it.EntityType,
		EntityID:    it.EntityID,
		Operation:   it.Operation,
		Payload:     it.OperationData,
		PrincipalID: it.PrincipalID,
		ClientCode:  it.ClientCode,
		PerformedAt: performed,
	}
	if err := h(fw.WithLogContext(ctx, cx), cx, ad); err != nil {
		span.Fail(err)
		w.retryOrDeadLetter(ctx, r, err.Error())
		return
	}
	w.complete(ctx, r)
}

func (w *Worker) handleMail(ctx context.Context, span *trace.Span, r claimedRow) {
	w.mu.RLock()
	h := w.mailHandler
	w.mu.RUnlock()
	if h == nil {
		// Release back to pending if handler vanished.
		w.deferRow(ctx, r, w.opts.baseBackoff, "no mail handler registered")
		return
	}
	if err := h(ctx, r.payload); err != nil {
		span.Fail(err)
		w.retryOrDeadLetter(ctx, r, err.Error())
		return
	}
	w.complete(ctx, r)
}

func (w *Worker) buildContext(clientStr, corrStr, rowID string) fw.Context {
	client := fw.PlatformClient
	if parsed, err := fw.ParseClientID(clientStr); err == nil {
		client = parsed
	}
	cx := fw.ServiceContextFor(client, workerPrincipal)
	if parsed, err := fw.ParseCorrelationID(corrStr); err == nil {
		cx = cx.WithCorrelation(parsed)
	} else if parsed, err := fw.ParseCorrelationID(rowID); err == nil {
		cx = cx.WithCorrelation(parsed)
	}
	if cause, err := fw.ParseCausationID(rowID); err == nil {
		cx = cx.WithCausation(cause)
	}
	if execID, err := fw.ParseExecutionID(rowID); err == nil {
		cx = cx.WithExecution(execID)
	}
	if !w.appCode.IsZero() {
		cx = cx.WithApplication(w.appCode)
	}
	return cx
}

func (w *Worker) complete(ctx context.Context, r claimedRow) {
	tag, err := w.db.Pool().Exec(ctx, markHandledSQL, r.id, w.clock.Now().Truncate(time.Microsecond), r.claimedAt)
	if err != nil {
		w.log.ErrorContext(ctx, "outbox-worker: failed to mark row handled", slog.String("id", r.id), slog.String("error", err.Error()))
		return
	}
	if tag.RowsAffected() == 0 {
		w.log.WarnContext(ctx, "outbox-worker: lease lost before marking row handled", slog.String("id", r.id))
		return
	}
	w.deliveries.With(r.rowType, "handled").Inc()
}

func (w *Worker) deferRow(ctx context.Context, r claimedRow, delay time.Duration, reason string) {
	nextAt := w.clock.Now().Add(delay).Truncate(time.Microsecond)
	tag, err := w.db.Pool().Exec(ctx, markDeferSQL, r.id, nextAt, truncate(reason, 1000), r.claimedAt)
	if err != nil {
		w.log.ErrorContext(ctx, "outbox-worker: failed to defer row", slog.String("id", r.id), slog.String("error", err.Error()))
		return
	}
	if tag.RowsAffected() == 0 {
		w.log.WarnContext(ctx, "outbox-worker: lease lost before deferring row", slog.String("id", r.id))
		return
	}
	w.deliveries.With(r.rowType, "deferred").Inc()
}

func (w *Worker) retryRow(ctx context.Context, r claimedRow, delay time.Duration, reason string) {
	nextAt := w.clock.Now().Add(delay).Truncate(time.Microsecond)
	tag, err := w.db.Pool().Exec(ctx, markRetrySQL, r.id, nextAt, truncate(reason, 1000), r.claimedAt)
	if err != nil {
		w.log.ErrorContext(ctx, "outbox-worker: failed to schedule retry for row", slog.String("id", r.id), slog.String("error", err.Error()))
		return
	}
	if tag.RowsAffected() == 0 {
		w.log.WarnContext(ctx, "outbox-worker: lease lost before scheduling retry", slog.String("id", r.id))
		return
	}
	w.deliveries.With(r.rowType, "retried").Inc()
}

func (w *Worker) retryOrDeadLetter(ctx context.Context, r claimedRow, reason string) {
	if r.retryCount+1 >= w.opts.maxRetries {
		w.deadLetter(ctx, r, reason)
		return
	}
	delay := w.backoffDelay(r.retryCount)
	w.retryRow(ctx, r, delay, reason)
}

func (w *Worker) deadLetter(ctx context.Context, r claimedRow, reason string) {
	tag, err := w.db.Pool().Exec(ctx, markDeadLetterSQL, r.id, w.clock.Now().Truncate(time.Microsecond), truncate(reason, 1000), r.claimedAt)
	if err != nil {
		w.log.ErrorContext(ctx, "outbox-worker: failed to dead-letter row", slog.String("id", r.id), slog.String("error", err.Error()))
		return
	}
	if tag.RowsAffected() == 0 {
		w.log.WarnContext(ctx, "outbox-worker: lease lost before dead-lettering row", slog.String("id", r.id))
		return
	}
	w.deliveries.With(r.rowType, "dead_letter").Inc()
	w.log.WarnContext(ctx, "outbox-worker: dead-lettered row",
		slog.String("id", r.id), slog.String("type", r.rowType), slog.String("reason", truncate(reason, 200)))
}

func (w *Worker) backoffDelay(attempt int) time.Duration {
	delay := w.opts.baseBackoff
	for i := 0; i < attempt && delay < w.opts.maxBackoff; i++ {
		if delay > w.opts.maxBackoff/2 {
			return w.opts.maxBackoff
		}
		delay *= 2
	}
	if delay > w.opts.maxBackoff {
		return w.opts.maxBackoff
	}
	return delay
}

func extractEndpoint(targetURL string) string {
	u, err := url.Parse(targetURL)
	if err != nil {
		return ""
	}
	p := strings.TrimRight(u.Path, "/")
	if _, after, ok := strings.CutLast(p, "/dispatch/"); ok {
		return after
	}
	return ""
}

func matchPattern(pattern, eventType string) bool {
	if pattern == "*" {
		return true
	}
	if prefix, ok := strings.CutSuffix(pattern, "*"); ok {
		return strings.HasPrefix(eventType, prefix)
	}
	return pattern == eventType
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}
