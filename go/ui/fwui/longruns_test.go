package fwui_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/dblock"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/longrun/longruntest"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/usecase"
)

// ---- the application: the orders export of the long-run module's tests ---------------------------

type exportParams struct {
	Pages int `json:"pages"`
}

type exportCheckpoint struct {
	Page int `json:"page"`
}

type exportResult struct {
	Pages int `json:"pages"`
}

var ordersExport = longrun.NewKind[exportParams, exportCheckpoint, exportResult]("orders-export")

// exportPage is one step: one page, and the progress in pages.
func exportPage(_ context.Context, _ fw.Context, s *longrun.Step[exportParams, exportCheckpoint, exportResult]) (longrun.Outcome[exportCheckpoint, exportResult], error) {
	next := exportCheckpoint{Page: s.Checkpoint.Page + 1}
	if next.Page >= s.Params.Pages {
		return s.Done(exportResult{Pages: next.Page}), nil
	}
	return s.Continue(next, longrun.Progress{Done: int64(next.Page), Total: int64(s.Params.Pages)}), nil
}

type exportRequested struct {
	Meta event.Metadata `json:"-"`
	Run  string         `json:"run"`
}

func (e exportRequested) Metadata() event.Metadata { return e.Meta }

type requestExport struct {
	runs   *longrun.Runs
	events *event.Factory
}

func (requestExport) Name() usecase.Name { return usecase.MustName("request-orders-export") }

func (requestExport) Validate(context.Context, fw.Context, exportParams) error { return nil }

func (requestExport) Authorize(context.Context, fw.Context, usecase.Valid[exportParams]) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u requestExport) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[exportParams], _ *database.DB) (*usecase.Plan[exportRequested], error) {
	started, err := longrun.Start(u.runs, cx, ordersExport, a.Command())
	if err != nil {
		return nil, err
	}
	ev := exportRequested{Meta: u.events.Metadata(cx, event.MustType("orders:reporting:export:requested"), started.ID()), Run: started.ID()}
	return usecase.NewPlan(ev, started.Step()), nil
}

var cancelAll = fw.MustPermission("orders:admin:long-runs:cancel")

// headers resolves a request's Context from the tests' headers.
type headers struct{}

func (headers) Resolve(r *http.Request) (fw.Context, error) {
	client := r.Header.Get("X-Client")
	if client == "" {
		return fw.Context{}, httpfw.Unauthenticated("sign in")
	}
	cx := fw.ContextFor(fw.MustClientID(client)).WithPrincipal(fw.MustPrincipalID(r.Header.Get("X-Principal")))
	if r.Header.Get("X-Cancel-All") != "" {
		cx = cx.WithPermissions(cancelAll)
	}
	return cx, nil
}

type longRunRig struct {
	t        *testing.T
	clock    *fwtest.Clock
	runs     *longrun.Runs
	lr       *fwui.LongRuns
	export   *usecase.Defined[exportParams, exportRequested]
	platform *longruntest.Platform
	ui       *fwui.Module
	srv      *httptest.Server
}

func newLongRunRig(t *testing.T) *longRunRig {
	t.Helper()
	dbURL := fwtest.NewDatabase(t).URL
	db, err := database.Open(t.Context(), "main", dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := database.ApplyMigrations(t.Context(), db, []fw.MigrationSet{
		{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()},
		{Module: dblock.ModuleID, Files: dblock.Migrations()},
		{Module: partitions.ModuleID, Files: partitions.Migrations()},
		{Module: push.ModuleID, Files: push.Migrations()},
		{Module: longrun.ModuleID, Files: longrun.Migrations()},
	}, slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}
	// a key for push tickets made for this test: never a literal in the repository
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"APP_ENV": "test", "DATABASE_INSTANCES_MAIN_URL": dbURL,
		"PUSH_DRIVER": "postgres", "PUSH_RELAY_INTERVAL": "50ms",
		"PUSH_STREAM_SECRET": base64.RawURLEncoding.EncodeToString(seed),
		"PUSH_TICKET_KEY":    "test:" + base64.RawURLEncoding.EncodeToString(seed),
		// one step per delivery, and a push for every step: the test moves the run a step at a time
		"LONGRUN_DELIVERY_BUDGET": "0s", "LONGRUN_PROGRESS_INTERVAL": "0s", "LONGRUN_REPAIR_INTERVAL": "0s",
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("database:\n  instances:\n    main: { url: placeholder }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := &longRunRig{t: t, clock: fwtest.NewClock(time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC))}
	app := fw.New("orders", fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithClock(r.clock), fw.WithOutput(io.Discard, io.Discard))
	dbDecl := database.Declare(app)
	web := httpfw.Declare(app)
	outbox := usecase.Declare(app)
	partsDecl := partitions.Declare(app)
	locksDecl := locks.Declare(app)
	pushDecl := push.Declare(app)
	pushDecl.Topic(longrun.OwnTopicPattern("orders"))
	runsDecl := longrun.Declare(app, web, longrun.CancelAll(cancelAll))
	uiDecl := fwui.Declare(app)
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		lks, err := locks.Build(ctx, b, locksDecl, locks.WithStore("main", func(context.Context, *fw.Boot) (locks.Store, error) {
			return dblock.NewStore(db), nil
		}))
		if err != nil {
			return nil, err
		}
		dbs, err := database.Connect(ctx, b, dbDecl)
		if err != nil {
			return nil, err
		}
		parts, err := partitions.Build(ctx, b, partsDecl, dbs,
			partitions.WithTable(push.LogTable()), partitions.WithTable(longrun.Table(partitions.DropAfter(90*24*time.Hour))))
		if err != nil {
			return nil, err
		}
		pushes, err := pushDecl.Build(ctx, b, db, lks, push.LogPartitions(parts))
		if err != nil {
			return nil, err
		}
		runs, err := runsDecl.Build(ctx, b, db, parts, longrun.WithPushes(pushes))
		if err != nil {
			return nil, err
		}
		if err := longrun.Handle(runs, ordersExport, exportPage); err != nil {
			return nil, err
		}
		if err := runs.DeliverTo("orders", "https://orders.example.com/fc/dispatch/long-runs"); err != nil {
			return nil, err
		}
		r.runs = runs
		runner, err := usecase.NewRunner(b, outbox, db)
		if err != nil {
			return nil, err
		}
		if r.export, err = usecase.Define(runner, requestExport{runs: runs, events: event.NewFactory(b.Clock(), b.Ids())}); err != nil {
			return nil, err
		}
		ui, err := uiDecl.Build(b)
		if err != nil {
			return nil, err
		}
		r.ui = ui
		// the component: a title by kind, a short debounce for the test, and no fallback interval,
		// so that every render after the first is a push's
		r.lr, err = fwui.NewLongRuns(ui, runs, pushes,
			fwui.LongRunTitle(func(_ context.Context, kind string) string {
				if kind == ordersExport.Name() {
					return "Orders export"
				}
				return ""
			}),
			fwui.LongRunLive(fwui.WithDebounce(20*time.Millisecond), fwui.WithFallbackPoll(0)))
		if err != nil {
			return nil, err
		}
		// the application's page of an export: the component, patched by the run's pushes while the
		// run is active (a run the caller may not read is the read route's 404)
		pages := httpfw.NewRoutes("orders")
		pages.HandleContext("GET /exports/{id}", func(w http.ResponseWriter, req *http.Request, cx fw.Context) error {
			panel, err := r.lr.Show(req.Context(), cx, req.PathValue("id"))
			if err != nil {
				return err
			}
			return ui.Views().Page(w, req, "Export", panel)
		})
		handler, err := httpfw.Compile([]*httpfw.Routes{ui.Routes(), runs.Routes(), r.lr.Routes(), pages}, httpfw.WithResolver(headers{}))
		if err != nil {
			return nil, err
		}
		r.srv = httptest.NewServer(handler)
		r.platform = longruntest.New(runs, db, r.clock)
		return nil, nil
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	t.Cleanup(func() {
		if r.srv != nil {
			r.srv.Close()
		}
		_ = run.Shutdown()
	})
	return r
}

var acmeAnn = fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_ann"))

func (r *longRunRig) start(pages int) string {
	r.t.Helper()
	committed, err := r.export.Run(r.t.Context(), acmeAnn, exportParams{Pages: pages})
	if err != nil {
		r.t.Fatalf("start: %v", err)
	}
	ev, _ := committed.Event()
	return ev.Run
}

// step delivers the run's next work job (not its deadline timer): one step, as the budget is 0.
func (r *longRunRig) step() {
	r.t.Helper()
	jobs, err := r.platform.Jobs(r.t.Context())
	if err != nil {
		r.t.Fatal(err)
	}
	for _, j := range jobs {
		if !j.Delivery.Deadline {
			if _, err := r.platform.Deliver(r.t.Context(), j); err != nil {
				r.t.Fatal(err)
			}
			return
		}
	}
	r.t.Fatal("no work job to deliver")
}

// request makes a request as a person of a client: a navigation to a page, a Datastar request to
// anything else.
func (r *longRunRig) request(ctx context.Context, method, path, client, principal string, cancelAll bool) *http.Response {
	r.t.Helper()
	var body io.Reader = http.NoBody
	if method == http.MethodPost {
		body = strings.NewReader(`{}`)
	}
	req, err := http.NewRequestWithContext(ctx, method, r.srv.URL+path, body)
	if err != nil {
		r.t.Fatal(err)
	}
	if !strings.HasPrefix(path, "/exports/") { // the page is a navigation; the rest is Datastar's
		req.Header.Set("Datastar-Request", "true")
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("X-Client", client)
	req.Header.Set("X-Principal", principal)
	if cancelAll {
		req.Header.Set("X-Cancel-All", "1")
	}
	resp, err := r.srv.Client().Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	return resp
}

func TestALongRunsComponentIsPatchedByItsPushesAndEndsWithTheRun(t *testing.T) {
	r := newLongRunRig(t)
	id := r.start(3)

	// the page shows the run, with the hook that opens its stream
	page := r.request(t.Context(), http.MethodGet, "/exports/"+id, "acme", "usr_ann", false)
	if html := readAll(t, page); page.StatusCode != http.StatusOK || !strings.Contains(html, `data-live-url="/ui/long-runs/`+id+`/live"`) ||
		!strings.Contains(html, "<!DOCTYPE html>") {
		t.Fatalf("the page: %d %s", page.StatusCode, html)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	resp := r.request(ctx, http.MethodGet, "/ui/long-runs/"+id+"/live", "acme", "usr_ann", false)
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("live: %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	stream := newReader(resp.Body)

	// on connect: the run as it is, queued, with the stream and the starter's cancel button
	first := stream.until(t, `data-state="queued"`)
	for _, want := range []string{
		`id="long-run-` + id + `"`, ">Orders export<", `data-live-url="/ui/long-runs/` + id + `/live"`,
		`data-action="/ui/long-runs/` + id + `/cancel"`,
	} {
		if !strings.Contains(first, want) {
			t.Fatalf("the first patch lacks %s:\n%s", want, first)
		}
	}

	// each step pushes; each push re-renders the component from the read route
	r.step()
	stream.until(t, "1 of 3")
	r.step()
	stream.until(t, "2 of 3")
	r.step()
	last := stream.until(t, `data-state="succeeded"`)
	if strings.Contains(last, "data-live-url") || strings.Contains(last, "data-action") {
		t.Fatalf("a finished run keeps its stream or its button:\n%s", last)
	}
	// after the final state the server ends the stream
	if !stream.ends(5 * time.Second) {
		t.Fatal("the stream did not end after the run ended")
	}
	// and a stream asked for a finished run is 204, which ends the browser's retries
	again := r.request(t.Context(), http.MethodGet, "/ui/long-runs/"+id+"/live", "acme", "usr_ann", false)
	_ = again.Body.Close()
	if again.StatusCode != http.StatusNoContent {
		t.Fatalf("live for a finished run: %d", again.StatusCode)
	}
}

func TestALongRunsComponentAppliesTheReadAndCancelRules(t *testing.T) {
	r := newLongRunRig(t)
	id := r.start(3)
	for name, who := range map[string][2]string{"another client": {"globex", "usr_ann"}, "another person": {"acme", "usr_bob"}} {
		resp := r.request(t.Context(), http.MethodGet, "/ui/long-runs/"+id+"/live", who[0], who[1], false)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("%s: live answered %d", name, resp.StatusCode)
		}
		resp = r.request(t.Context(), http.MethodPost, "/ui/long-runs/"+id+"/cancel", who[0], who[1], false)
		body := readAll(t, resp)
		// a Datastar request is answered 200 with the refusal as a flash message
		if resp.StatusCode != http.StatusOK || !strings.Contains(body, "Not found.") || strings.Contains(body, "long-run-"+id) {
			t.Errorf("%s: cancel answered %d %s", name, resp.StatusCode, body)
		}
	}
	if v, err := r.runs.View(t.Context(), acmeAnn, id); err != nil || !v.CanCancel || v.CancelRequested {
		t.Fatalf("a refused cancel changed the run: %+v %v", v, err)
	}

	// the starter: the component again, without the button, with the stop note
	resp := r.request(t.Context(), http.MethodPost, "/ui/long-runs/"+id+"/cancel", "acme", "usr_ann", false)
	body := readAll(t, resp)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `id="long-run-`+id+`"`) ||
		!strings.Contains(body, "Stopping after the current step.") || strings.Contains(body, "data-action") {
		t.Fatalf("cancel by the starter: %d %s", resp.StatusCode, body)
	}
	// the worker makes it CANCELLED at the next delivery
	r.step()
	shown, err := r.lr.Show(t.Context(), acmeAnn, id)
	if err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	if err := shown.Render(t.Context(), &b); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(b.String(), `data-state="cancelled"`) || strings.Contains(b.String(), "<progress") {
		t.Fatalf("show after the cancel: %s", b.String())
	}
	if _, err := r.lr.Show(t.Context(), fw.ContextFor(fw.MustClientID("globex")).WithPrincipal(fw.MustPrincipalID("usr_ann")), id); err == nil {
		t.Fatal("another client was shown the run")
	}
}

func TestLongRunPropsMapTheView(t *testing.T) {
	r := newLongRunRig(t)
	at := time.Date(2026, 12, 4, 9, 0, 5, 0, time.UTC)
	v := longrun.RunView{
		ID: "run_1", Kind: "orders-export", State: longrun.Failed, CanCancel: true,
		Progress: longrun.RunProgress{Done: 2, Total: 5}, NextAttemptAt: &at,
		Error: &longrun.RunError{Code: "REPORT_EMPTY", Message: "There are no orders to report on."},
	}
	got := r.lr.Props(t.Context(), v)
	want := kit.LongRunProps{
		ID: "long-run-run_1", Title: "Orders export", State: kit.LongRunFailed, Done: 2, Total: 5, Retrying: true,
		ErrorMessage: "There are no orders to report on.", CancelAction: "/ui/long-runs/run_1/cancel", Live: "/ui/long-runs/run_1/live",
	}
	if got != want {
		t.Fatalf("props:\n got %+v\nwant %+v", got, want)
	}
	v = longrun.RunView{
		ID: "run_2", Kind: "other", State: longrun.Succeeded,
		ResultObject: &longrun.RunObject{FileName: "orders.csv", Href: "/api/long-runs/run_2/result", Bytes: 9},
	}
	got = r.lr.Props(t.Context(), v)
	if got.Title != "" || got.CancelAction != "" || got.ResultHref != "/api/long-runs/run_2/result" || got.ResultName != "orders.csv" {
		t.Fatalf("props of a finished run: %+v", got)
	}

	// the routes' prefix is literal segments
	for _, bad := range []string{"ui", "/ui/", "/u i", "/{id}"} {
		if _, err := fwui.NewLongRuns(r.ui, r.runs, nil, fwui.LongRunPrefix(bad)); err == nil {
			t.Errorf("prefix %q was accepted", bad)
		}
	}
	if _, err := fwui.NewLongRuns(r.ui, nil, nil); err == nil {
		t.Error("no long-run module was accepted")
	}
	other, err := fwui.NewLongRuns(r.ui, r.runs, nil, fwui.LongRunPrefix("/admin/pages"))
	if err != nil {
		t.Fatal(err)
	}
	if p := other.Props(t.Context(), longrun.RunView{ID: "run_3", State: longrun.Running, CanCancel: true}); p.Live != "/admin/pages/long-runs/run_3/live" ||
		p.CancelAction != "/admin/pages/long-runs/run_3/cancel" {
		t.Fatalf("props under another prefix: %+v", p)
	}
}

func readAll(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// sseReader reads a stream in the background, so a test can wait for a text or for the end.
type sseReader struct {
	chunks chan string
	done   chan struct{}
	seen   strings.Builder
}

func newReader(body io.Reader) *sseReader {
	s := &sseReader{chunks: make(chan string, 64), done: make(chan struct{})}
	go func() {
		defer close(s.done)
		buf := make([]byte, 4096)
		for {
			n, err := body.Read(buf)
			if n > 0 {
				s.chunks <- string(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	return s
}

// until reads until the stream has written want since the last call, and returns what it read.
func (s *sseReader) until(t *testing.T, want string) string {
	t.Helper()
	start := s.seen.Len()
	deadline := time.After(15 * time.Second)
	for {
		if text := s.seen.String()[start:]; strings.Contains(text, want) {
			return text
		}
		select {
		case c := <-s.chunks:
			s.seen.WriteString(c)
		case <-s.done:
			for drained := false; !drained; {
				select {
				case c := <-s.chunks:
					s.seen.WriteString(c)
				default:
					drained = true
				}
			}
			if text := s.seen.String()[start:]; strings.Contains(text, want) {
				return text
			}
			t.Fatalf("the stream ended without %q:\n%s", want, s.seen.String()[start:])
		case <-deadline:
			t.Fatalf("no %q within 15s:\n%s", want, s.seen.String()[start:])
		}
	}
}

// ends reports whether the stream ends within d.
func (s *sseReader) ends(d time.Duration) bool {
	timeout := time.After(d)
	for {
		select {
		case <-s.chunks:
		case <-s.done:
			return true
		case <-timeout:
			return false
		}
	}
}
