package fwui_test

import (
	"bufio"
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
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowtest"
)

type wfStartEvt struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

func (e wfStartEvt) Metadata() event.Metadata { return e.Meta }

type wfStartUC struct {
	usecase.NoValidation[map[string]string]
	wf     *workflow.Workflows
	kind   workflow.Kind[map[string]string, map[string]string, string]
	events *event.Factory
}

func (wfStartUC) Authorize(context.Context, fw.Context, map[string]string) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u wfStartUC) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[map[string]string], _ database.Conn) (*usecase.Plan[wfStartEvt], error) {
	started, err := workflow.Start(u.wf, cx, u.kind, a.Command())
	if err != nil {
		return nil, err
	}
	ev := wfStartEvt{Meta: u.events.Metadata(cx, event.MustType("orders:wf:run:started"), started.ID()), ID: started.ID()}
	return usecase.NewPlan(ev, started.Step()), nil
}

type wfSignalCmd struct {
	RunID string
}

type wfSignalEvt struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

func (e wfSignalEvt) Metadata() event.Metadata { return e.Meta }

type wfSignalUC struct {
	usecase.NoValidation[wfSignalCmd]
	wf     *workflow.Workflows
	token  workflow.Token[string]
	events *event.Factory
}

func (wfSignalUC) Authorize(context.Context, fw.Context, wfSignalCmd) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u wfSignalUC) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[wfSignalCmd], _ database.Conn) (*usecase.Plan[wfSignalEvt], error) {
	resumed, err := workflow.Resume(u.wf, cx, u.token.For(a.Command().RunID), "approved")
	if err != nil {
		return nil, err
	}
	ev := wfSignalEvt{Meta: u.events.Metadata(cx, event.MustType("orders:wf:run:signalled"), a.Command().RunID), ID: a.Command().RunID}
	return usecase.NewPlan(ev, resumed.Step()), nil
}

func TestWorkflowsLiveComponentRendersStagesStreamsUpdatesAndEnds(t *testing.T) {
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
		{Module: workflow.ModuleID, Files: workflow.Migrations()},
	}, slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}

	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"APP_ENV":                     "test",
		"DATABASE_INSTANCES_MAIN_URL": dbURL,
		"PUSH_TICKET_KEY":             "test:" + base64.RawURLEncoding.EncodeToString(seed),
		"WORKFLOW_REPAIR_INTERVAL":    "0s",
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("database:\n  instances:\n    main: { url: placeholder }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	clock := fwtest.NewClock(time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC))
	app := fw.New("orders", fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithClock(clock), fw.WithOutput(io.Discard, io.Discard))
	dbDecl := database.Declare(app)
	outbox := usecase.Declare(app)
	partsDecl := partitions.Declare(app)
	locksDecl := locks.Declare(app)
	pushDecl := push.Declare(app)
	pushDecl.Topic(workflow.TopicPattern("orders"), push.Requires("orders:workflow:view"))
	wfDecl := workflow.Declare(app)
	uiDecl := fwui.Declare(app)

	kind := workflow.NewKind[map[string]string, map[string]string, string]("quote-approval",
		workflow.InitialState("await-approval"),
		workflow.Stages(
			workflow.Stage{Key: "review", Label: "Review"},
			workflow.Stage{Key: "done", Label: "Completed"},
		),
	)
	sigApprove := workflow.NewToken[string]("approve")

	var (
		startUC  *usecase.Defined[map[string]string, wfStartEvt]
		signalUC *usecase.Defined[wfSignalCmd, wfSignalEvt]
		plat     *workflowtest.Platform
		srv      *httptest.Server
		wfc      *fwui.Workflows
		wfcPush  *fwui.Workflows // the same component over a UI module that has a push gateway
		wfcLoop  *fwui.Workflows // and over one whose gateway is plain http on a loopback host (APP_ENV is test)
	)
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
		parts, err := partitions.Build(ctx, b, partsDecl, dbs, workflow.WithTables(partitions.DropAfter(90*24*time.Hour))...)
		if err != nil {
			return nil, err
		}
		pushes, err := pushDecl.Build(ctx, b, db, lks)
		if err != nil {
			return nil, err
		}
		wf, err := wfDecl.Build(ctx, b, db, parts, workflow.WithPushes(pushes))
		if err != nil {
			return nil, err
		}
		spec := workflow.Define(kind, func(in map[string]string) map[string]string { return in }).
			WaitState("await-approval", func(m workflow.RunMeta, _ map[string]string) workflow.WaitSpec[map[string]string] {
				w := workflow.NewWait[map[string]string]()
				return workflow.OnSignal(w, sigApprove.For(m.ID()), func(sc *workflow.SignalContext[map[string]string], v string) (workflow.Transition[map[string]string], error) {
					d := sc.Data
					d["decision"] = v
					return workflow.Goto("finish", d), nil
				}, workflow.WaitMeta{Label: "Waiting for approval"})
			}, workflow.StageOf("review"), workflow.TransitionsTo("finish")).
			TxState("finish", func(tc *workflow.TxContext[map[string]string]) (workflow.Transition[map[string]string], error) {
				d := tc.Data
				return workflow.Complete(d["decision"], d), nil
			}, workflow.StageOf("done"), workflow.Terminal())
		if err := workflow.Register(wf, spec); err != nil {
			return nil, err
		}
		if err := wf.DeliverTo("orders", "https://orders.example.com/fc/dispatch/workflows"); err != nil {
			return nil, err
		}
		runner, err := usecase.NewRunner(b, outbox, db)
		if err != nil {
			return nil, err
		}
		ef := event.NewFactory(b.Clock(), b.Ids())
		if startUC, err = usecase.Define(runner, usecase.MustName("start-live-workflow"), wfStartUC{wf: wf, kind: kind, events: ef}); err != nil {
			return nil, err
		}
		if signalUC, err = usecase.Define(runner, usecase.MustName("signal-live-workflow"), wfSignalUC{wf: wf, token: sigApprove, events: ef}); err != nil {
			return nil, err
		}
		ui, err := uiDecl.Build(b)
		if err != nil {
			return nil, err
		}
		wfc, err = fwui.NewWorkflows(ui, wf, pushes,
			fwui.WorkflowTitle(func(_ context.Context, k string) string {
				if k == "quote-approval" {
					return "Quote approval"
				}
				return k
			}),
			fwui.WorkflowLive(fwui.WithFallbackPoll(20*time.Millisecond)),
		)
		if err != nil {
			return nil, err
		}
		// a second UI module, told of a push gateway: the component under /gw is in gateway mode
		uiPush, err := uiDecl.Build(b, fwui.WithPushGateway("https://platform.example.com/api"))
		if err != nil {
			return nil, err
		}
		listeners, err := fwui.NewPushListeners(uiPush, pushes)
		if err != nil {
			return nil, err
		}
		if wfcPush, err = fwui.NewWorkflows(uiPush, wf, pushes, fwui.WorkflowPrefix("/gw"), fwui.WorkflowPush(listeners)); err != nil {
			return nil, err
		}
		uiLoop, err := uiDecl.Build(b, fwui.WithPushGateway("http://localhost:8080/api"))
		if err != nil {
			return nil, err
		}
		loopListeners, err := fwui.NewPushListeners(uiLoop, pushes, fwui.PushPrefix("/lo"))
		if err != nil {
			return nil, err
		}
		if wfcLoop, err = fwui.NewWorkflows(uiLoop, wf, pushes, fwui.WorkflowPrefix("/lo"), fwui.WorkflowPush(loopListeners)); err != nil {
			return nil, err
		}
		pages := httpfw.NewRoutes("orders")
		pages.HandleContext("GET /quotes/{id}", func(w http.ResponseWriter, req *http.Request, cx fw.Context) error {
			panel, err := wfc.Show(req.Context(), cx, req.PathValue("id"))
			if err != nil {
				return err
			}
			return ui.Views().Page(w, req, "Quote", panel)
		})
		h, err := httpfw.Compile([]*httpfw.Routes{ui.Routes(), wfc.Routes(), wfcPush.Routes(), wfcLoop.Routes(), listeners.Routes(), pages}, httpfw.WithResolver(headers{}))
		if err != nil {
			return nil, err
		}
		srv = httptest.NewServer(h)
		plat = workflowtest.New(wf, db, clock)
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if srv != nil {
			srv.Close()
		}
		_ = run.Shutdown()
	})
	if startUC == nil || signalUC == nil || plat == nil || srv == nil {
		t.Fatal("test rig did not initialize")
	}

	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
	committed, err := startUC.Run(t.Context(), cx, map[string]string{"quote": "q1"})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	if _, err := plat.Run(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Render page while WAITING: shows title, stage labels, wait label, and SSE data-init.
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/quotes/"+ev.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Client", "acme")
	req.Header.Set("X-Principal", "usr_1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("page status %d: %s", resp.StatusCode, string(body))
	}
	html := string(body)
	for _, want := range []string{"Quote approval", "Waiting for approval", "Review", "Completed", "/ui/workflows/" + ev.ID + "/live"} {
		if !strings.Contains(html, want) {
			t.Fatalf("page missing %q:\n%s", want, html)
		}
	}

	// Gateway mode while WAITING: the push listener for the run's topic in place of the stream's
	// hook, and a refresh route that answers one render and ends.
	refreshUnder := func(prefix string) string {
		t.Helper()
		rreq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+prefix+"/workflows/"+ev.ID+"/refresh", nil)
		if err != nil {
			t.Fatal(err)
		}
		rreq.Header.Set("X-Client", "acme")
		rreq.Header.Set("X-Principal", "usr_1")
		rreq.Header.Set("Datastar-Request", "true")
		rresp, err := http.DefaultClient.Do(rreq)
		if err != nil {
			t.Fatal(err)
		}
		out, _ := io.ReadAll(rresp.Body) // returns only because the server ended the response
		_ = rresp.Body.Close()
		if rresp.StatusCode != http.StatusOK || strings.Count(string(out), "event: datastar-patch-elements") != 1 {
			t.Fatalf("refresh: %d\n%s", rresp.StatusCode, out)
		}
		return string(out)
	}
	refresh := func() string { t.Helper(); return refreshUnder("/gw") }
	waiting := refresh()
	for _, want := range []string{
		`<fc-push id="workflow-` + ev.ID + `-push" hidden data-gateway="https://platform.example.com/api" data-topics="orders:`,
		`data-ticket-url="/ui/push/ticket"`, `data-refresh-url="/gw/workflows/` + ev.ID + `/refresh"`, "Waiting for approval",
	} {
		if !strings.Contains(waiting, want) {
			t.Fatalf("gateway mode: the render lacks %s:\n%s", want, waiting)
		}
	}
	if strings.Contains(waiting, "data-live-url") {
		t.Fatalf("gateway mode: the render opens a stream too:\n%s", waiting)
	}
	// a loopback gateway, which test takes: gateway mode all the same
	if loop := refreshUnder("/lo"); !strings.Contains(loop, `<fc-push id="workflow-`+ev.ID+`-push" hidden data-gateway="http://localhost:8080/api" data-topics="orders:`) ||
		!strings.Contains(loop, `data-ticket-url="/lo/push/ticket"`) || strings.Contains(loop, "data-live-url") {
		t.Fatalf("gateway mode with a loopback gateway:\n%s", loop)
	}

	// Open the live SSE stream, then resume and finish the workflow; verify the SSE stream delivers
	// the completed state and closes cleanly.
	streamCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	sreq, err := http.NewRequestWithContext(streamCtx, http.MethodGet, srv.URL+"/ui/workflows/"+ev.ID+"/live", nil)
	if err != nil {
		t.Fatal(err)
	}
	sreq.Header.Set("X-Client", "acme")
	sreq.Header.Set("X-Principal", "usr_1")
	sresp, err := http.DefaultClient.Do(sreq)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sresp.Body.Close() }()
	if sresp.StatusCode != http.StatusOK {
		t.Fatalf("live status %d", sresp.StatusCode)
	}

	readDone := make(chan string, 1)
	go func() {
		var buf bytes.Buffer
		sc := bufio.NewScanner(sresp.Body)
		for sc.Scan() {
			buf.WriteString(sc.Text())
			buf.WriteByte('\n')
		}
		readDone <- buf.String()
	}()

	// Let initial render settle, then signal and advance to COMPLETED.
	time.Sleep(150 * time.Millisecond)
	if _, err := signalUC.Run(t.Context(), cx, wfSignalCmd{RunID: ev.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := plat.Run(t.Context()); err != nil {
		t.Fatal(err)
	}

	streamOut := <-readDone
	if !strings.Contains(streamOut, "Completed") {
		t.Fatalf("SSE stream did not emit terminal update:\n%s", streamOut)
	}

	// Subsequent live request on terminal run answers 204 No Content.
	req2, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/ui/workflows/"+ev.ID+"/live", nil)
	if err != nil {
		t.Fatal(err)
	}
	req2.Header.Set("X-Client", "acme")
	req2.Header.Set("X-Principal", "usr_1")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusNoContent {
		t.Fatalf("terminal live status = %d, want 204", resp2.StatusCode)
	}

	// Gateway mode after the end: one more render, without the listener, so the browser stops listening.
	if done := refresh(); strings.Contains(done, "fc-push") || !strings.Contains(done, `data-state="completed"`) {
		t.Fatalf("gateway mode: the final render:\n%s", done)
	}
}
