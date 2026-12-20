package adminui_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/fwui/adminui"
)

type wfTestResolver struct{}

func (wfTestResolver) Resolve(r *http.Request) (fw.Context, error) {
	cx := fw.ContextFor(fw.MustClientID(r.Header.Get("X-Client"))).WithPrincipal(fw.MustPrincipalID("usr_admin"))
	var perms []fw.Permission
	for s := range strings.FieldsSeq(r.Header.Get("X-Permissions")) {
		perms = append(perms, fw.MustPermission(s))
	}
	return cx.WithPermissions(perms...), nil
}

func TestAdminWorkflowsPageRendersListDiagramWaterfallAndGatedPayload(t *testing.T) {
	t.Parallel()
	p := &platform{calls: map[string]int{}, fail: map[string]*httpfw.Error{}}

	qWf := httpfw.Query[string]("workflow").Optional()
	qSt := httpfw.Query[string]("state").Optional()
	qAt := httpfw.Query[string]("attr").Optional()
	qOv := httpfw.Query[string]("overdue").Optional()
	listOp := getOp("/api/admin/workflows", "listAdminWorkflows", perm("workflows", "view"), qWf, qSt, qAt, qOv, qLimit, qAfter)
	getOneOp := getOp("/api/admin/workflows/{id}", "getAdminWorkflow", perm("workflows", "view"))
	payloadOp := getOp("/api/admin/workflows/{id}/payload", "getAdminWorkflowPayload", perm("workflows", "inspect-payload"))
	type reasonIn struct {
		Reason string `json:"reason"`
	}
	rRules := validate.Of(validate.FieldOf(func(b *reasonIn) *string { return &b.Reason }, validate.MaxLength(500)))
	retryOp := httpfw.Post[reasonIn, wire]("/api/admin/workflows/{id}/retry", rRules).
		ID("retryAdminWorkflow").Tag("admin").Permission(fw.MustPermission(perm("workflows", "retry"))).Path(pID).Build()
	wakeOp := httpfw.PostNoBody[wire]("/api/admin/workflows/{id}/wake").
		ID("wakeAdminWorkflow").Tag("admin").Permission(fw.MustPermission(perm("workflows", "retry"))).Path(pID).Build()
	cancelOp := httpfw.Post[reasonIn, wire]("/api/admin/workflows/{id}/cancel", rRules).
		ID("cancelAdminWorkflow").Tag("admin").Permission(fw.MustPermission(perm("workflows", "cancel"))).Path(pID).Build()

	runRow := obj{
		"id": "wfr_01TEST", "clientId": "acme", "workflow": "approve-expense", "version": 1,
		"state": "FAILED", "currentState": "payout", "correlationId": "corr_42",
		"transitions": 3, "updatedAt": "2026-12-11T10:00:00Z", "errorCode": "STEP_FAILED", "errorMessage": "bank down",
	}

	// runs that ended or will end by a cancel: the reason is the caller's text, in cancelReason only
	// (workflows contract, "The record of an ending"), so the run has no error message
	const cancelReason = `Duplicate of <b>wfr_01TEST</b> & "safe" to stop`
	otherRuns := map[string]obj{
		"wfr_02CANCELLED": {
			"id": "wfr_02CANCELLED", "clientId": "acme", "workflow": "approve-expense", "version": 1, "state": "CANCELLED",
			"currentState": "payout", "updatedAt": "2026-12-18T10:00:00Z", "cancelRequested": true, "cancelReason": cancelReason,
		},
		"wfr_03STOPPING": {
			"id": "wfr_03STOPPING", "clientId": "acme", "workflow": "approve-expense", "version": 1, "state": "WAITING",
			"currentState": "payout", "updatedAt": "2026-12-18T10:00:00Z", "cancelRequested": true, "cancelReason": "No longer needed",
		},
		"wfr_04NOREASON": {
			"id": "wfr_04NOREASON", "clientId": "acme", "workflow": "approve-expense", "version": 1, "state": "CANCELLED",
			"currentState": "payout", "updatedAt": "2026-12-18T10:00:00Z", "cancelRequested": true,
		},
		// a reason left on a run that was not cancelled and is not being stopped is not shown
		"wfr_05COMPLETED": {
			"id": "wfr_05COMPLETED", "clientId": "acme", "workflow": "approve-expense", "version": 1, "state": "COMPLETED",
			"currentState": "done", "updatedAt": "2026-12-18T10:00:00Z", "cancelReason": "stale reason",
		},
	}

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("app:\n  health:\n    timeout: 3s\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := fw.New(app,
		fw.WithEnvironment(map[string]string{"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0"}),
		fw.WithConfigDir(dir), fw.WithOutput(io.Discard, io.Discard), fw.WithLogger(slog.New(slog.DiscardHandler)),
	)
	web := httpfw.Declare(a)
	adm := admin.Declare(web, fw.MustApplicationCode(app))
	adm.Section(admin.NewSection(adminui.Workflows, "Workflows", "/admin/workflows", perm("workflows", "view")).
		Serving(listOp, getOneOp, payloadOp, retryOp, wakeOp, cancelOp))
	ud := fwui.Declare(a)

	var handler http.Handler
	run, err := a.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		admRoutes, err := adm.Build(b)
		if err != nil {
			return nil, err
		}
		uiMod, err := ud.Build(b)
		if err != nil {
			return nil, err
		}
		pages, err := adminui.New(uiMod, adm)
		if err != nil {
			return nil, err
		}
		rt := httpfw.NewRoutes("test-wf")
		rt.Bind(httpfw.Handle(listOp, func(_ context.Context, _ fw.Context, _ httpfw.In[httpfw.NoBody]) (wire, error) {
			return wire{body: obj{"items": []obj{runRow}}}, p.hit("listAdminWorkflows")
		}))
		rt.Bind(httpfw.Handle(getOneOp, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (wire, error) {
			if run, ok := otherRuns[in.Request.PathValue("id")]; ok {
				return wire{body: obj{"run": run, "transitions": []obj{}, "mermaid": ""}}, p.hit("getAdminWorkflow")
			}
			return wire{body: obj{
				"run": runRow,
				"transitions": []obj{{
					"seq": 1, "stateName": "payout", "stateKind": "EXTERNAL", "outcome": "FAILED", "attempts": 3, "durationMs": 420,
				}},
				"mermaid": "stateDiagram-v2\n    [*] --> payout\n    payout --> [*]\n",
			}}, p.hit("getAdminWorkflow")
		}))
		rt.Bind(httpfw.Handle(payloadOp, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (wire, error) {
			in.ResponseHeader.Set("Cache-Control", "no-store")
			return wire{body: obj{"runId": "wfr_01TEST", "purged": false, "input": obj{"amount": 500}}}, p.hit("getAdminWorkflowPayload")
		}))
		rt.Bind(httpfw.Handle(retryOp, func(_ context.Context, _ fw.Context, _ httpfw.In[reasonIn]) (wire, error) {
			return wire{body: runRow}, p.hit("retryAdminWorkflow")
		}))
		rt.Bind(httpfw.Handle(wakeOp, func(_ context.Context, _ fw.Context, _ httpfw.In[httpfw.NoBody]) (wire, error) {
			return wire{body: runRow}, p.hit("wakeAdminWorkflow")
		}))
		rt.Bind(httpfw.Handle(cancelOp, func(_ context.Context, _ fw.Context, _ httpfw.In[reasonIn]) (wire, error) {
			return wire{body: runRow}, p.hit("cancelAdminWorkflow")
		}))
		srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{uiMod.Routes(), admRoutes, rt, pages.Routes()}, httpfw.WithResolver(wfTestResolver{}))
		if err != nil {
			return nil, err
		}
		handler = srv.Handler()
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })

	send := func(method, path, body string, perms ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("X-Client", "acme")
		req.Header.Set("X-Permissions", strings.Join(perms, " "))
		if method == http.MethodPost {
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	viewPerms := []string{perm("workflows", "view")}
	allPerms := []string{perm("workflows", "view"), perm("workflows", "inspect-payload"), perm("workflows", "retry"), perm("workflows", "cancel")}

	// List page renders run row.
	rec := send(http.MethodGet, "/admin/workflows", "", viewPerms...)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "approve-expense (wfr_01TEST)") {
		t.Fatalf("list page: %d %s", rec.Code, rec.Body.String())
	}

	// Detail page renders Mermaid <fc-diagram> and waterfall, hides payload & retry buttons for view-only viewer!
	rec = send(http.MethodGet, "/admin/workflows/wfr_01TEST", "", viewPerms...)
	body := rec.Body.String()
	if rec.Code != http.StatusOK || !strings.Contains(body, "<fc-diagram") || !strings.Contains(body, "stateDiagram-v2") {
		t.Fatalf("detail page missing diagram: %d", rec.Code)
	}
	if strings.Contains(body, "/payload") || strings.Contains(body, "/retry") {
		t.Errorf("view-only viewer must not see payload reveal or retry actions")
	}
	// a failed run shows its error as an error, and no cancel reason
	if !strings.Contains(body, "border-destructive/50 text-destructive") || !strings.Contains(body, "bank down") || strings.Contains(body, "#i-ban") {
		t.Errorf("a failed run's alert: %s", body)
	}

	// A cancelled run shows the reason it was cancelled for: escaped, in the neutral style, not as an error.
	rec = send(http.MethodGet, "/admin/workflows/wfr_02CANCELLED", "", viewPerms...)
	body = rec.Body.String()
	escaped := `Duplicate of &lt;b&gt;wfr_01TEST&lt;/b&gt; &amp; &#34;safe&#34; to stop`
	if rec.Code != http.StatusOK || !strings.Contains(body, escaped) || strings.Contains(body, "<b>wfr_01TEST</b>") {
		t.Fatalf("a cancelled run's reason: %d %s", rec.Code, body)
	}
	at := strings.Index(body, escaped)
	alert := body[strings.LastIndex(body[:at], `<div class="grid w-full`):at] // the alert's markup up to its description
	if !strings.Contains(alert, "border-border text-foreground") || strings.Contains(alert, "destructive") ||
		!strings.Contains(alert, "#i-ban") || !strings.Contains(alert, ">Reason<") {
		t.Errorf("the reason's alert is not the neutral one: %s", alert)
	}
	if strings.Contains(body, "border-destructive/50 text-destructive") {
		t.Errorf("a cancelled run is shown an error: %s", body)
	}
	// ... and a run that was asked to stop and has not stopped yet shows it too
	if b := send(http.MethodGet, "/admin/workflows/wfr_03STOPPING", "", viewPerms...).Body.String(); !strings.Contains(b, "No longer needed") || !strings.Contains(b, "#i-ban") {
		t.Errorf("a run asked to stop: %s", b)
	}
	// ... no reason given, or a run that was not cancelled: no alert
	for _, id := range []string{"wfr_04NOREASON", "wfr_05COMPLETED"} {
		r := send(http.MethodGet, "/admin/workflows/"+id, "", viewPerms...)
		if b := r.Body.String(); r.Code != http.StatusOK || strings.Contains(b, "#i-ban") || strings.Contains(b, "stale reason") || strings.Contains(b, `<div class="grid w-full`) {
			t.Errorf("%s: %d %s", id, r.Code, b)
		}
	}

	// Viewer with all perms sees actions and can reveal payload with Cache-Control: no-store!
	rec = send(http.MethodGet, "/admin/workflows/wfr_01TEST", "", allPerms...)
	if !strings.Contains(rec.Body.String(), "/retry") || !strings.Contains(rec.Body.String(), "/payload") {
		t.Errorf("operator should see retry and reveal payload actions")
	}
	rec = send(http.MethodPost, "/admin/workflows/wfr_01TEST/payload", "", allPerms...)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" || !strings.Contains(rec.Body.String(), "500") {
		t.Fatalf("payload reveal: %d cc=%q body=%s", rec.Code, rec.Header().Get("Cache-Control"), rec.Body.String())
	}
	// Retry posts cleanly and redirects (native form POST).
	rec = send(http.MethodPost, "/admin/workflows/wfr_01TEST/retry", "reason=fixed", allPerms...)
	if rec.Code != http.StatusSeeOther || p.count("retryAdminWorkflow") != 1 {
		t.Fatalf("retry action: %d count=%d", rec.Code, p.count("retryAdminWorkflow"))
	}
}
