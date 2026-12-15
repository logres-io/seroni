package logres_test

import (
	"context"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/usecase"
)

// Long-running operations end to end (long-running operations contract): a run started by a use
// case, its dispatch jobs taken from the outbox and delivered, signed, to the named dispatch
// endpoint the way the platform delivers them, across a restart of the application.

type lrParams struct {
	Pages int `json:"pages"`
}

type lrCheckpoint struct {
	Page int `json:"page"`
}

type lrResult struct {
	Pages int `json:"pages"`
}

var lrExport = longrun.NewKind[lrParams, lrCheckpoint, lrResult]("orders-export")

type lrRequested struct {
	Meta event.Metadata `json:"-"`
	Run  string         `json:"run"`
}

func (e lrRequested) Metadata() event.Metadata { return e.Meta }

type lrRequest struct {
	runs   *longrun.Runs
	events *event.Factory
}

func (lrRequest) Name() usecase.Name { return usecase.MustName("request-orders-export") }

func (lrRequest) Validate(context.Context, fw.Context, lrParams) error { return nil }

func (lrRequest) Authorize(context.Context, fw.Context, usecase.Valid[lrParams]) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u lrRequest) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[lrParams], _ *database.DB) (*usecase.Plan[lrRequested], error) {
	started, err := longrun.Start(u.runs, cx, lrExport, a.Command())
	if err != nil {
		return nil, err
	}
	ev := lrRequested{Meta: u.events.Metadata(cx, event.MustType("orders:reporting:export:requested"), started.ID()), Run: started.ID()}
	return usecase.NewPlan(ev, started.Step()), nil
}

// lrResolver resolves the caller of the runs' routes from the test's headers.
type lrResolver struct{}

func (lrResolver) Resolve(req *http.Request) (fw.Context, error) {
	client := req.Header.Get("X-Client")
	if client == "" {
		return fw.Context{}, httpfw.Unauthenticated("sign in")
	}
	return fw.ContextFor(fw.MustClientID(client)).WithPrincipal(fw.MustPrincipalID(req.Header.Get("X-Principal"))), nil
}

// lrRig is an application with the FlowCatalyst module and long-running operations, on a database.
type lrRig struct {
	*rig
	t       *testing.T
	runs    *longrun.Runs
	request *usecase.Defined[lrParams, lrRequested]
	boot    *fw.Boot
	runner  *usecase.Runner
	mainDB  *database.DB
	api     http.Handler
	// delivered are the outbox jobs this test has had acknowledged
	delivered map[string]bool
}

const lrPagesTable = "CREATE TABLE IF NOT EXISTS exported_pages (run text NOT NULL, page int NOT NULL, PRIMARY KEY (run, page))"

// lrOptions are what a test adds to the application: options of the long-run module, definitions
// of its own, and handlers registered beside the runs' receiver.
type lrOptions struct {
	runs     []longrun.Option
	define   func(d *logres.Declared)
	register func(fc *logres.Platform) error
	// declare declares more modules; built runs after the runs' receiver with the rig's boot,
	// database and runner
	declare func(app *fw.App)
	built   func(lr *lrRig, fc *logres.Platform) error
	// platform is the fake the application talks to (a new one when nil)
	platform *fakePlatform
}

// startLongRuns starts the application on a database: each start is a new process on the same data.
func startLongRuns(t *testing.T, dbURL string, env map[string]string, more ...lrOptions) (*lrRig, error) {
	t.Helper()
	lr := &lrRig{t: t, delivered: map[string]bool{}}
	var extra lrOptions
	if len(more) > 0 {
		extra = more[0]
	}
	var (
		outbox   *usecase.Declared
		parts    *partitions.Declared
		declared *longrun.Declared
		boot     *fw.Boot
		dbs      *database.Databases
	)
	all := map[string]string{"FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL": "https://orders.example.com"}
	maps.Copy(all, env)
	r, err := tryRig(t, rigOptions{
		dbURL: dbURL, migrate: true, env: all, define: extra.define, platform: extra.platform,
		withDatabases: func(d *database.Databases) { dbs = d },
		declare: func(app *fw.App) {
			outbox = usecase.Declare(app)
			parts = partitions.Declare(app)
			declared = longrun.Declare(app, nil)
			if extra.declare != nil {
				extra.declare(app)
			}
		},
		buildOpts: func(b *fw.Boot) []logres.BuildOption { boot = b; return nil },
		register: func(fc *logres.Platform) error {
			ctx := t.Context()
			db, _ := dbs.Default()
			if _, err := db.Pool().Exec(ctx, lrPagesTable); err != nil {
				return err
			}
			built, err := partitions.Build(ctx, boot, parts, dbs,
				partitions.WithTable(longrun.Table(partitions.DropAfter(90*24*time.Hour))))
			if err != nil {
				return err
			}
			runs, err := declared.Build(ctx, boot, db, built, extra.runs...)
			if err != nil {
				return err
			}
			clock, _ := boot.Clock().(*fwtest.Clock)
			// one page a step, written in the step's transaction; a step takes four seconds
			err = longrun.Handle(runs, lrExport, func(ctx context.Context, _ fw.Context, s *longrun.Step[lrParams, lrCheckpoint, lrResult]) (longrun.Outcome[lrCheckpoint, lrResult], error) {
				if _, err := s.Tx.Conn().Exec(ctx, "INSERT INTO exported_pages (run, page) VALUES ($1, $2)", s.Run, s.Checkpoint.Page); err != nil {
					return longrun.Outcome[lrCheckpoint, lrResult]{}, err
				}
				clock.Advance(4 * time.Second)
				next := lrCheckpoint{Page: s.Checkpoint.Page + 1}
				if next.Page >= s.Params.Pages {
					return s.Done(lrResult{Pages: next.Page}), nil
				}
				return s.Continue(next, longrun.Progress{Done: int64(next.Page), Total: int64(s.Params.Pages)}), nil
			})
			if err != nil {
				return err
			}
			if err := logres.ServeLongRuns(fc, runs); err != nil {
				return err
			}
			if extra.register != nil {
				if err := extra.register(fc); err != nil {
					return err
				}
			}
			runner, err := usecase.NewRunner(boot, outbox, db)
			if err != nil {
				return err
			}
			lr.boot, lr.runner, lr.runs, lr.mainDB = boot, runner, runs, db
			if extra.built != nil {
				if err := extra.built(lr, fc); err != nil {
					return err
				}
			}
			if lr.request, err = usecase.Define(runner, lrRequest{runs: runs, events: event.NewFactory(boot.Clock(), boot.Ids())}); err != nil {
				return err
			}
			api, err := httpfw.Compile([]*httpfw.Routes{runs.Routes()}, httpfw.WithResolver(lrResolver{}), httpfw.WithClock(boot.Clock()))
			if err != nil {
				return err
			}
			lr.runs, lr.api = runs, api
			return nil
		},
	})
	lr.rig = r
	return lr, err
}

func mustLongRuns(t *testing.T, dbURL string, env map[string]string, more ...lrOptions) *lrRig {
	t.Helper()
	lr, err := startLongRuns(t, dbURL, env, more...)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	return lr
}

var lrAnn = fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_ann"))

// start runs the use case that starts an export and returns the run's id.
func (lr *lrRig) start(pages int) string {
	lr.t.Helper()
	committed, err := lr.request.Run(lr.t.Context(), lrAnn, lrParams{Pages: pages})
	if err != nil {
		lr.t.Fatalf("start: %v", err)
	}
	ev, _ := committed.Event()
	return ev.Run
}

// lrJob is a dispatch job of a run as it lies in the outbox.
type lrJob struct {
	id, payload string
}

// jobs returns the dispatch jobs in the outbox that this rig has not had acknowledged, in order.
func (lr *lrRig) jobs() []lrJob {
	lr.t.Helper()
	rows, err := lr.db().Pool().Query(lr.t.Context(), "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id")
	if err != nil {
		lr.t.Fatal(err)
	}
	defer rows.Close()
	var out []lrJob
	for rows.Next() {
		var j lrJob
		if err := rows.Scan(&j.id, &j.payload); err != nil {
			lr.t.Fatal(err)
		}
		if !lr.delivered[j.id] {
			out = append(out, j)
		}
	}
	return out
}

// job returns the i-th job that is not acknowledged yet.
func (lr *lrRig) job(i int) lrJob {
	lr.t.Helper()
	jobs := lr.jobs()
	if i >= len(jobs) {
		lr.t.Fatalf("there are %d jobs, wanted number %d", len(jobs), i)
	}
	return jobs[i]
}

// deliver posts a job to a dispatch endpoint ("" is the default one) the way the platform does: the
// envelope of the outbox item, signed at the application's time, with the job's id, its code and
// its client in the headers.
func (lr *lrRig) deliver(j lrJob, endpoint string) reply {
	lr.t.Helper()
	job, err := fakeplatform.JobFromOutbox(j.payload)
	if err != nil {
		lr.t.Fatal(err)
	}
	req, err := fakeplatform.DeliverTo(lr.t.Context(), receivers, endpoint, fakeplatform.Signing{Secret: testSecret, At: lr.clock.Now()}, job)
	if err != nil {
		lr.t.Fatal(err)
	}
	got := lr.postRequest(req)
	if got.status == 200 && got.body == `{"ack":true}` {
		lr.delivered[j.id] = true
	}
	return got
}

// lrEndpoint is the named dispatch endpoint of the runs' jobs.
const lrEndpoint = longrun.EndpointName

// call sends a request to the runs' routes as a caller.
func (lr *lrRig) call(method, path, client, principal string) reply {
	lr.t.Helper()
	req := httptest.NewRequest(method, path, nil)
	req.RemoteAddr = "192.0.2.1:1234"
	req.Header.Set("X-Client", client)
	req.Header.Set("X-Principal", principal)
	rec := httptest.NewRecorder()
	lr.api.ServeHTTP(rec, req)
	b, _ := io.ReadAll(rec.Result().Body)
	return reply{rec.Code, rec.Result().Header, string(b)}
}

func (lr *lrRig) run(id string) longrun.Run {
	lr.t.Helper()
	run, ok, err := lr.runs.Read(lr.t.Context(), lrAnn, id)
	if err != nil || !ok {
		lr.t.Fatalf("read %s: %v %v", id, ok, err)
	}
	return run
}

func (lr *lrRig) pages(id string) int {
	lr.t.Helper()
	var n int
	if err := lr.db().Pool().QueryRow(lr.t.Context(), "SELECT count(*) FROM exported_pages WHERE run = $1", id).Scan(&n); err != nil {
		lr.t.Fatal(err)
	}
	return n
}

func TestALongRunIsStartedByAUseCaseRunOnItsOwnEndpointAndSurvivesARestart(t *testing.T) {
	dbURL := fwtest.NewDatabase(t).URL
	a := mustLongRuns(t, dbURL, nil)
	id := a.start(5)

	// the record and its two jobs committed with the use case; the jobs go to the named endpoint
	jobs := a.jobs()
	if len(jobs) != 2 || a.run(id).State != longrun.Queued {
		t.Fatalf("after the start: %d jobs, %+v", len(jobs), a.run(id))
	}
	work, timer := jobs[0], jobs[1]
	for _, want := range []string{
		`"code":"orders:long-run:orders-export"`, `"targetUrl":"https://orders.example.com/fc/dispatch/long-runs"`,
		`"clientCode":"acme"`, `"messageGroup":"` + id + `"`, `"idempotencyKey":"` + id + `:1"`,
	} {
		if !strings.Contains(work.payload, want) {
			t.Errorf("the work job lacks %s: %s", want, work.payload)
		}
	}
	if !strings.Contains(timer.payload, `"scheduledFor":"2026-10-09T13:00:00Z"`) || strings.Contains(timer.payload, "messageGroup") {
		t.Errorf("the timer: %s", timer.payload)
	}

	// the work has an endpoint of its own: nothing is registered on the default one, which is not even served
	if got := a.deliver(work, ""); got.status != 404 {
		t.Fatalf("the default endpoint: %d %s", got.status, got.body)
	}
	// the first delivery takes three steps (4s each, a budget of 10s), saves each checkpoint and
	// hands over to a follow-up job written with the third
	if got := a.deliver(work, lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the first delivery: %d %s", got.status, got.body)
	}
	run := a.run(id)
	if run.State != longrun.Running || run.Steps != 3 || run.Done != 3 || run.Total != 5 || a.pages(id) != 3 {
		t.Fatalf("after the first delivery: %+v pages=%d", run, a.pages(id))
	}
	var checkpoint string
	if err := a.db().Pool().QueryRow(t.Context(), "SELECT checkpoint::text FROM fw_long_runs WHERE id = $1", id).Scan(&checkpoint); err != nil || checkpoint != `{"page": 3}` {
		t.Fatalf("checkpoint %q %v", checkpoint, err)
	}
	// a duplicate of the first job: acknowledged, and nothing happens
	if got := a.deliver(work, lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the duplicate: %d %s", got.status, got.body)
	}
	if again := a.run(id); again.Steps != 3 || a.pages(id) != 3 {
		t.Fatalf("the duplicate took a step: %+v", again)
	}
	// while it runs, its starter reads it; nobody else does
	if got := a.call("GET", "/api/long-runs/"+id, "acme", "usr_ann"); got.status != 200 || !strings.Contains(got.body, `"state":"RUNNING"`) || !strings.Contains(got.body, `"progress":{"done":3,"total":5}`) {
		t.Fatalf("read: %d %s", got.status, got.body)
	}
	if got := a.call("GET", "/api/long-runs/"+id, "globex", "usr_ann"); got.status != 404 {
		t.Fatalf("another client read the run: %d %s", got.status, got.body)
	}
	if got := a.call("GET", "/api/long-runs/"+id, "acme", "usr_bob"); got.status != 404 {
		t.Fatalf("another principal read the run: %d %s", got.status, got.body)
	}

	// the application restarts in the middle: a new process, the same database
	at := a.clock.Now()
	if err := a.rig.run.Shutdown(); err != nil {
		t.Fatal(err)
	}
	b := mustLongRuns(t, dbURL, nil)
	b.clock.Set(at)
	b.delivered = a.delivered
	left := b.jobs()
	if len(left) != 2 || !strings.Contains(left[1].payload, `\"seq\":2`) {
		t.Fatalf("jobs after the restart: %+v", left)
	}
	if got := b.deliver(left[1], lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the follow-up delivery: %d %s", got.status, got.body)
	}
	run = b.run(id)
	if run.State != longrun.Succeeded || run.Steps != 5 || string(run.Result) != `{"pages":5}` || b.pages(id) != 5 {
		t.Fatalf("after the restart: %+v pages=%d", run, b.pages(id))
	}
	if got := b.call("GET", "/api/long-runs/"+id, "acme", "usr_ann"); got.status != 200 || !strings.Contains(got.body, `"result":{"pages":5}`) {
		t.Fatalf("read: %d %s", got.status, got.body)
	}
	// the timer of the time limit arrives an hour later and finds the run finished
	b.clock.Advance(time.Hour)
	if got := b.deliver(left[0], lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the timer: %d %s", got.status, got.body)
	}
	if after := b.run(id); after.State != longrun.Succeeded || !after.UpdatedAt.Equal(run.UpdatedAt) {
		t.Fatalf("the timer changed a finished run: %+v", after)
	}
}

func TestALongRunIsCancelledAtItsNextStepAndADeliveryWaitsForTheOneThatHoldsTheRun(t *testing.T) {
	lr := mustLongRuns(t, fwtest.NewDatabase(t).URL, nil)
	id := lr.start(8)
	work := lr.job(0)

	// another delivery holds the run (its lock): this one is put off, not run beside it
	tx, err := lr.db().Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(t.Context(), "SELECT pg_advisory_xact_lock(hashtextextended('fw-long-run:' || $1, 0))", id); err != nil {
		t.Fatal(err)
	}
	if got := lr.deliver(work, lrEndpoint); got.status != 200 || got.body != `{"ack":false,"delaySeconds":2}` {
		t.Fatalf("a delivery beside another: %d %s", got.status, got.body)
	}
	if err := tx.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	if lr.run(id).State != longrun.Queued {
		t.Fatalf("the deferred delivery moved the run: %+v", lr.run(id))
	}

	if got := lr.deliver(work, lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the first delivery: %d %s", got.status, got.body)
	}
	// another client cannot cancel it; its starter can
	if got := lr.call("POST", "/api/long-runs/"+id+"/cancel", "globex", "usr_ann"); got.status != 404 {
		t.Fatalf("another client cancelled the run: %d %s", got.status, got.body)
	}
	got := lr.call("POST", "/api/long-runs/"+id+"/cancel", "acme", "usr_ann")
	if got.status != 200 || !strings.Contains(got.body, `"cancelRequested":true`) || !strings.Contains(got.body, `"state":"RUNNING"`) {
		t.Fatalf("cancel: %d %s", got.status, got.body)
	}
	// the follow-up job sees the mark before its first step
	followUp := lr.job(1)
	if got := lr.deliver(followUp, lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the follow-up delivery: %d %s", got.status, got.body)
	}
	run := lr.run(id)
	if run.State != longrun.Cancelled || run.Steps != 3 || lr.pages(id) != 3 {
		t.Fatalf("cancelled: %+v pages=%d", run, lr.pages(id))
	}
	// a job for a cancelled run is acknowledged and does nothing
	if got := lr.deliver(followUp, lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("a job for a cancelled run: %d %s", got.status, got.body)
	}
	if after := lr.run(id); !after.UpdatedAt.Equal(run.UpdatedAt) || lr.pages(id) != 3 {
		t.Fatalf("a cancelled run changed: %+v", after)
	}
}

func TestServeLongRunsNeedsTheTargetBaseURLAndADisabledModuleStartsNoRun(t *testing.T) {
	_, err := startLongRuns(t, fwtest.NewDatabase(t).URL, map[string]string{"FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL": ""})
	if texts := strings.Join(problemTexts(err), "\n"); err == nil || !strings.Contains(texts, "flowcatalyst.subscription-target-base-url") || !strings.Contains(texts, "long-running operations") {
		t.Fatalf("without the base URL: %v", err)
	}
	_, err = startLongRuns(t, fwtest.NewDatabase(t).URL, map[string]string{"FLOWCATALYST_RECEIVERS_ENABLED": "false"})
	if texts := strings.Join(problemTexts(err), "\n"); err == nil || !strings.Contains(texts, "flowcatalyst.receivers.enabled") {
		t.Fatalf("without the receivers: %v", err)
	}
	off := mustLongRuns(t, fwtest.NewDatabase(t).URL, map[string]string{"FLOWCATALYST_ENABLED": "false"})
	if _, err := off.request.Run(t.Context(), lrAnn, lrParams{Pages: 1}); err == nil {
		t.Fatal("a run was started with nothing to deliver its jobs")
	}
	if n := count(t, off.db(), "fw_long_runs"); n != 0 {
		t.Fatalf("runs written: %d", n)
	}
	if !strings.Contains(off.logs.all(), "a run cannot be started") {
		t.Fatalf("no warning in the log:\n%s", off.logs.all())
	}
}

// ---- the event of a run that ended, and the local driver ---------------------------------------------

// lrEndedEndpoint is the named dispatch endpoint the application handles the end of a run on.
const lrEndedEndpoint = "export-ended"

func TestTheEndOfALongRunIsAnEventTypeOfTheApplicationThatItSubscribesToLikeItsOwn(t *testing.T) {
	// what the application's handler was given
	type handled struct {
		cx    fw.Context
		event longrun.Ended
	}
	var (
		mu   sync.Mutex
		seen []handled
	)
	lr := mustLongRuns(t, fwtest.NewDatabase(t).URL, nil, lrOptions{
		// the application subscribes to the event of its runs as to any event type of its own, and
		// handles it on a named endpoint of its own
		define: func(d *logres.Declared) {
			d.Definitions("orders").Subscription(logres.NewSubscription("export-ended", "An export ended",
				"/fc/dispatch/"+lrEndedEndpoint, longrun.EndedType("orders")))
		},
		register: func(fc *logres.Platform) error {
			return logres.OnDispatchNamed(fc.Receivers(), lrEndedEndpoint, longrun.EndedType("orders"),
				func(_ context.Context, cx fw.Context, d logres.Delivery[longrun.Ended]) (logres.DispatchResult, error) {
					mu.Lock()
					defer mu.Unlock()
					seen = append(seen, handled{cx: cx, event: d.Data})
					return logres.Ack{}, nil
				})
		},
	})
	// the receiving half put the event type among the definitions, and the sync sends it
	codes := func() []string {
		var out []string
		for _, e := range lr.fc.Catalog().EventTypes() {
			out = append(out, e.Code)
		}
		return out
	}
	if got := codes(); !slices.Equal(got, []string{"orders:long-run:run:ended"}) {
		t.Fatalf("event types in the catalog: %v", got)
	}
	if _, err := lr.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatal(err)
	}
	sent, ok := lr.platform.syncOf("event-types")
	if !ok {
		t.Fatal("no sync of the event types")
	}
	if et := sent.json(t)["eventTypes"].([]any)[0].(map[string]any); et["code"] != "orders:long-run:run:ended" || et["name"] != "Long run ended" {
		t.Fatalf("the event type sent: %v", et)
	}
	subs, _ := lr.platform.syncOf("subscriptions")
	if !strings.Contains(subs.body, `"orders:long-run:run:ended"`) || !strings.Contains(subs.body, "https://orders.example.com/fc/dispatch/export-ended") {
		t.Fatalf("the subscription sent: %s", subs.body)
	}

	// a run of two steps ends in its first delivery: the worker wrote the event with the last step
	id := lr.start(2)
	if got := lr.deliver(lr.job(0), lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the delivery: %d %s", got.status, got.body)
	}
	run := lr.run(id)
	if run.State != longrun.Succeeded {
		t.Fatalf("the run: %+v", run)
	}
	var payloads []string
	rows, err := lr.db().Pool().Query(t.Context(),
		"SELECT payload FROM outbox_messages WHERE type = 'EVENT' AND payload::jsonb->>'type' = $1 ORDER BY id", longrun.EndedType("orders"))
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			t.Fatal(err)
		}
		payloads = append(payloads, p)
	}
	rows.Close()
	if len(payloads) != 1 {
		t.Fatalf("end events in the outbox: %v", payloads)
	}
	// the event's cause is the dispatch job whose delivery ended the run
	work := lr.jobsOf(id)
	if len(work) != 2 || !strings.Contains(payloads[0], `"causationId":"`+work[0].id+`"`) || !strings.Contains(payloads[0], `"clientCode":"acme"`) {
		t.Fatalf("the event row: %s", payloads[0])
	}

	// the platform delivers it to the subscription like any event: the handler gets the typed data
	job, err := fakeplatform.JobFromEvent("0HZXEQ5Y8JY5Z", payloads[0])
	if err != nil {
		t.Fatal(err)
	}
	deliverEvent := func(endpoint string) reply {
		req, err := fakeplatform.DeliverTo(t.Context(), receivers, endpoint, fakeplatform.Signing{Secret: testSecret, At: lr.clock.Now()}, job)
		if err != nil {
			t.Fatal(err)
		}
		return lr.postRequest(req)
	}
	if got := deliverEvent(lrEndedEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the event's delivery: %d %s", got.status, got.body)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 1 || seen[0].cx.Client().String() != "acme" {
		t.Fatalf("the handler saw %+v", seen)
	}
	if e := seen[0].event; e.ID != id || e.Kind != "orders-export" || e.State != longrun.Succeeded || e.ErrorCode != "" || e.StartedBy != "usr_ann" ||
		!e.CreatedAt.Equal(run.CreatedAt) || !e.StartedAt.Equal(run.StartedAt) || !e.FinishedAt.Equal(run.FinishedAt) {
		t.Fatalf("the event the handler got: %+v, the run: %+v", e, run)
	}
	// the event is not a job of the runs: on the runs' own endpoint it names no run and does nothing
	if got := deliverEvent(lrEndpoint); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("the event on the runs' endpoint: %d %s", got.status, got.body)
	}
	if after := lr.run(id); !after.UpdatedAt.Equal(run.UpdatedAt) {
		t.Fatalf("the event changed the run: %+v", after)
	}
}

// jobsOf returns the dispatch jobs of one run in the outbox, in order, acknowledged or not.
func (lr *lrRig) jobsOf(run string) []lrJob {
	lr.t.Helper()
	rows, err := lr.db().Pool().Query(lr.t.Context(),
		"SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload::jsonb->>'externalId' = $1 ORDER BY id", run)
	if err != nil {
		lr.t.Fatal(err)
	}
	defer rows.Close()
	var out []lrJob
	for rows.Next() {
		var j lrJob
		if err := rows.Scan(&j.id, &j.payload); err != nil {
			lr.t.Fatal(err)
		}
		out = append(out, j)
	}
	return out
}

func TestALocalDriverIsRefusedBesideThePlatformsReceiverAndDeliversWhenThePlatformIsOff(t *testing.T) {
	// the platform is on and the receiver would deliver the runs' jobs: the local driver beside it is refused
	_, err := startLongRuns(t, fwtest.NewDatabase(t).URL, nil, lrOptions{runs: []longrun.Option{longrun.WithLocalDelivery()}})
	if texts := strings.Join(problemTexts(err), "\n"); err == nil || !strings.Contains(texts, "longrun.WithLocalDelivery") ||
		!strings.Contains(texts, "cannot be used together with the platform's receiver") {
		t.Fatalf("the local driver beside the receiver: %v", err)
	}

	// the platform is off (APP_ENV is test): the local driver is the one deliverer, and a run started
	// by the use case runs to its end with nothing delivered by hand
	off := mustLongRuns(t, fwtest.NewDatabase(t).URL, map[string]string{"FLOWCATALYST_ENABLED": "false"},
		lrOptions{runs: []longrun.Option{longrun.WithLocalDelivery()}})
	id := off.start(3)
	waitFor(t, "the run to succeed", func() bool { return off.run(id).State == longrun.Succeeded })
	if run := off.run(id); run.Steps != 3 || string(run.Result) != `{"pages":3}` || off.pages(id) != 3 {
		t.Fatalf("the run: %+v pages=%d", run, off.pages(id))
	}
	if logs := off.logs.all(); strings.Contains(logs, "a run cannot be started") || !strings.Contains(logs, "delivered in this process (longrun.WithLocalDelivery)") {
		t.Fatalf("the log of a disabled module with the local driver:\n%s", logs)
	}
}
