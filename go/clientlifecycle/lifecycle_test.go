package clientlifecycle_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/clientlifecycle/clientlifecycletest"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/usecase"
)

func operator() fw.Context {
	return fw.ContextFor(fw.PlatformClient).WithPrincipal(fw.MustPrincipalID("usr_operator")).
		WithTier(fw.TierAnchor).WithPermissions(manage)
}

func user(c fw.ClientID, perms ...fw.Permission) fw.Context {
	return fw.ContextFor(c).WithPrincipal(fw.MustPrincipalID("usr_ann")).WithPermissions(perms...)
}

func TestAServedClientIsOnboardedBeforeTheGateOpens(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	if err := r.registry.Check(ctx, user(acme), false); codeOf(err) != clientlifecycle.CodeNotServed {
		t.Fatalf("a client the platform never named: %v, want %s", err, clientlifecycle.CodeNotServed)
	}
	r.platform.Serve(acme)
	if _, err := r.platform.Announce(ctx); err != nil {
		t.Fatal(err)
	}
	row := r.wantState(acme, clientlifecycle.Onboarding)
	if row.RunID == "" {
		t.Fatal("the onboarding started no run")
	}
	err := r.registry.Check(ctx, user(acme), false)
	if codeOf(err) != clientlifecycle.CodeNotReady {
		t.Fatalf("while onboarding: %v, want %s", err, clientlifecycle.CodeNotReady)
	}
	if ra, ok := err.(interface{ RetryAfter() time.Duration }); !ok || ra.RetryAfter() != 5*time.Second {
		t.Fatalf("CLIENT_NOT_READY carries no Retry-After of 5s: %#v", err)
	}
	if a, err := r.registry.Admit(ctx, user(acme)); err != nil || a != (clientlifecycle.Hold{Delay: 30 * time.Second}) {
		t.Fatalf("a delivery while onboarding: %#v, %v", a, err)
	}
	r.run()
	row = r.wantState(acme, clientlifecycle.Active)
	if row.OnboardedAt.IsZero() || row.RunID != "" {
		t.Fatalf("onboarded row: %+v", row)
	}
	if r.onboarded.Load() != 1 || r.count("SELECT count(*) FROM tickets WHERE client_id = 'acme'") != 1 {
		t.Fatal("the onboarding hook did not run once")
	}
	if err := r.registry.Check(ctx, user(acme), false); err != nil {
		t.Fatalf("an ACTIVE client: %v", err)
	}
	if got := r.events(acme); !slices.Equal(got, []string{"onboarding-started", "onboarded"}) {
		t.Fatalf("events: %v", got)
	}
	// the announcement delivered again changes nothing: its revision is not newer
	if _, err := r.platform.Announce(ctx); err != nil {
		t.Fatal(err)
	}
	if got := r.events(acme); len(got) != 2 {
		t.Fatalf("a repeated announcement wrote events: %v", got)
	}
}

func TestSuspensionHoldsTheClientAndReturnServesItAgain(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	r.platform.Suspend(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Suspended)
	if r.suspended.Load() != 1 {
		t.Fatal("the suspension hook did not run")
	}
	if err := r.registry.Check(ctx, user(acme), false); codeOf(err) != clientlifecycle.CodeSuspended {
		t.Fatalf("a suspended client: %v", err)
	}
	if err := r.registry.Check(ctx, user(acme), true); err != nil {
		t.Fatalf("a route open to held clients: %v", err)
	}
	if err := r.registry.Check(ctx, user(acme).WithTier(fw.TierAnchor), false); err != nil {
		t.Fatalf("a platform operator: %v", err)
	}
	if a, _ := r.registry.Admit(ctx, user(acme)); a != (clientlifecycle.Hold{Delay: 15 * time.Minute}) {
		t.Fatalf("a delivery for a suspended client: %#v", a)
	}
	active, err := r.registry.Active(ctx)
	if err != nil || len(active) != 0 {
		t.Fatalf("Active lists a suspended client: %v %v", active, err)
	}
	r.platform.Serve(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Active)
	if r.resumed.Load() != 1 {
		t.Fatal("the return hook did not run")
	}
	if got := r.events(acme); !slices.Equal(got, []string{"onboarding-started", "onboarded", "suspended", "resumed"}) {
		t.Fatalf("events: %v", got)
	}
}

func TestDisablingTheApplicationHoldsTheClient(t *testing.T) {
	r := newRig(t, rigOptions{})
	r.platform.Serve(acme)
	r.run()
	r.platform.Disable(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Suspended)
}

func TestOffboardingExportsWaitsClaimsPurgesAndReports(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.platform.Serve(beta)
	r.run()
	// a file of the client's under the purge prefix, and one of another client
	files, err := r.stores.Get("files")
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"clients/acme/a.txt", "clients/acme/b/c.txt", "clients/beta/a.txt"} {
		if err := files.Put(ctx, k, []byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	// a document link of the client's and one of another client (fw_document_links joins the
	// framework's tables the purge deletes, document-links contract section 9)
	for i, c := range []string{"acme", "beta"} {
		if _, err := r.db.Pool().Exec(ctx, `INSERT INTO fw_document_links (id, client_id, token_hash, store, object_key, reference,
    created_at, expires_at, correlation_id) VALUES ($1, $2::text, $3, 'files', 'clients/' || $2::text || '/a.txt', 'r', $4, $5, 'c')`,
			"dl_"+fw.EncodeTSID(uint64(t0.UnixMilli())<<22+uint64(i)), c, make([]byte, 32), t0, t0.Add(day)); err != nil {
			t.Fatal(err)
		}
	}
	date := t0.Add(60 * day)
	id := r.platform.Offboard(acme, date)
	r.run()
	row := r.wantState(acme, clientlifecycle.Offboarding)
	if row.OffboardingID != id || !row.PurgeAt.Equal(date.Add(-72*time.Hour)) {
		t.Fatalf("offboarding row: id %s purge_at %v", row.OffboardingID, row.PurgeAt)
	}
	if row.ExportedAt.IsZero() || row.ExportRunID == "" {
		t.Fatalf("the offboarding export did not succeed: %+v", row)
	}
	if err := r.registry.Check(ctx, user(acme), false); codeOf(err) != clientlifecycle.CodeSuspended {
		t.Fatalf("an offboarding client: %v", err)
	}
	view, found, err := r.registry.LatestExport(ctx, user(acme))
	if err != nil || !found || view.Run.State != longrun.Succeeded || len(view.Files) != 1 || view.Files[0].Name != "tickets.csv" || view.Files[0].SHA256 == "" {
		t.Fatalf("latest export: %+v %v %v", view, found, err)
	}
	// nothing happens before the purge's instant
	r.advance(50 * day)
	r.run()
	r.wantState(acme, clientlifecycle.Offboarding)
	if len(r.platform.Claims()) != 0 {
		t.Fatal("claimed before the purge's instant")
	}
	r.at(row.PurgeAt)
	r.run()
	row = r.wantState(acme, clientlifecycle.Purged)
	if !slices.Equal(r.platform.Claims(), []string{id}) {
		t.Fatalf("claims: %v", r.platform.Claims())
	}
	if r.count("SELECT count(*) FROM tickets WHERE client_id = 'acme'") != 0 || r.count("SELECT count(*) FROM tickets WHERE client_id = 'beta'") != 1 {
		t.Fatal("the purge hook did not delete exactly the client's rows")
	}
	if r.count("SELECT count(*) FROM fw_document_links WHERE client_id = 'acme'") != 0 || r.count("SELECT count(*) FROM fw_document_links WHERE client_id = 'beta'") != 1 {
		t.Fatal("the purge did not delete exactly the client's document links")
	}
	if _, found, _ := files.Get(ctx, "clients/acme/a.txt"); found {
		t.Fatal("the purge prefix was not deleted")
	}
	if _, found, _ := files.Get(ctx, "clients/beta/a.txt"); !found {
		t.Fatal("the purge deleted another client's file")
	}
	exports, _ := r.stores.Get("exports")
	page, err := objectstoreList(ctx, exports, "clients/acme/")
	if err != nil || len(page) != 0 {
		t.Fatalf("the export survived the purge: %v %v", page, err)
	}
	// the key is destroyed: the protected note of another row could not be read
	if _, err := r.prot.Seal(ctx, user(acme), note, protect.NewValue("x")); err == nil {
		t.Fatal("sealing for a purged client succeeded")
	}
	proofs, err := r.registry.Proofs(ctx, acme)
	if err != nil || len(proofs) != 1 {
		t.Fatalf("proofs: %v %v", proofs, err)
	}
	p := proofs[0]
	if p.OffboardingID != id || p.KeyDestroyedAt.IsZero() || !p.NoCopyAfter.Equal(p.KeyDestroyedAt.Add(clientlifecycle.KeyErasureWait)) || p.ReportedAt.IsZero() {
		t.Fatalf("proof: %+v", p)
	}
	names := map[string]int64{}
	for _, h := range p.Hooks {
		names[h.Name] = h.Count
	}
	if names["tickets"] != 1 || names["data-key"] != 1 || names["objects:files"] != 2 || names["fw_document_links"] != 1 {
		t.Fatalf("proof's counts: %+v", p.Hooks)
	}
	reports := r.platform.Reports()
	if len(reports) != 1 || reports[0].OffboardingID != id || !reports[0].Proof.NoCopyAfter.Equal(p.NoCopyAfter) {
		t.Fatalf("reports: %+v", reports)
	}
	if err := r.registry.Check(ctx, user(acme), true); codeOf(err) != clientlifecycle.CodeClosed {
		t.Fatalf("a purged client: %v", err)
	}
	if a, _ := r.registry.Admit(ctx, user(acme)); a != (clientlifecycle.Drop{}) {
		t.Fatalf("a delivery for a purged client: %#v", a)
	}
	want := []string{"onboarding-started", "onboarded", "offboarding-started", "exported", "purge-started", "purged"}
	if got := r.events(acme); !slices.Equal(got, want) {
		t.Fatalf("events: %v, want %v", got, want)
	}
	// the platform's announcement that the entitlement is gone leaves the client PURGED
	r.wantState(acme, clientlifecycle.Purged)
	r.wantState(beta, clientlifecycle.Active)
}

func TestThePurgeDeletesTheClientsLongRunResults(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.platform.Serve(beta)
	r.run()
	files, err := r.stores.Get("files")
	if err != nil {
		t.Fatal(err)
	}
	// results whose records a dropped partition took: found by the key's client segment; another
	// client's, and one of a client whose code starts with acme's, stay
	for _, k := range []string{
		longrun.ObjectKey(acme, "run_gone", "report.csv"), longrun.ObjectKey(acme, "run_gone", "b/report.csv"),
		longrun.ObjectKey(beta, "run_other", "report.csv"), longrun.ObjectKey(fw.MustClientID("acmeco"), "run_x", "report.csv"),
		"long-runs/run_old/report.csv",
	} {
		if err := files.Put(ctx, k, []byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	id := r.platform.Offboard(acme, t0.Add(60*day))
	r.run()
	row := r.wantState(acme, clientlifecycle.Offboarding)
	// a result written under the key of go/v0.5.0 (no client segment) is found through its record
	if _, err := r.db.Pool().Exec(ctx, "UPDATE fw_long_runs SET result_store = 'files', result_key = 'long-runs/run_old/report.csv' WHERE id = $1 AND client_id = 'acme'", row.ExportRunID); err != nil {
		t.Fatal(err)
	}
	r.at(row.PurgeAt)
	r.run()
	r.wantState(acme, clientlifecycle.Purged)
	keys, err := objectstoreList(ctx, files, "long-runs/")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"long-runs/acmeco/run_x/report.csv", "long-runs/beta/run_other/report.csv"}; !slices.Equal(keys, want) {
		t.Fatalf("result objects after the purge: %v, want %v", keys, want)
	}
	proofs, err := r.registry.Proofs(ctx, acme)
	if err != nil || len(proofs) != 1 || proofs[0].OffboardingID != id {
		t.Fatalf("proofs: %v %v", proofs, err)
	}
	names := map[string]int64{}
	for _, h := range proofs[0].Hooks {
		names[h.Name] = h.Count
	}
	if names["fw_long_runs:objects"] != 1 || names["long-runs:files"] != 2 || names["long-runs:exports"] != 0 {
		t.Fatalf("proof's counts: %+v", proofs[0].Hooks)
	}
}

func TestACancelledOffboardingReturnsTheClientAndDeletesItsExport(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	r.platform.Offboard(acme, t0.Add(60*day))
	r.run()
	r.wantState(acme, clientlifecycle.Offboarding)
	if !r.platform.CancelOffboarding(acme) {
		t.Fatal("the stand-in did not cancel")
	}
	r.run()
	row := r.wantState(acme, clientlifecycle.Active)
	if row.OffboardingID != "" || !row.PurgeAt.IsZero() {
		t.Fatalf("the cancelled offboarding stayed on the row: %+v", row)
	}
	exports, _ := r.stores.Get("exports")
	if keys, err := objectstoreList(ctx, exports, "clients/acme/"); err != nil || len(keys) != 0 {
		t.Fatalf("the export of a cancelled offboarding stayed: %v %v", keys, err)
	}
	// the timer fires and finds nothing to do
	r.advance(60 * day)
	r.run()
	r.wantState(acme, clientlifecycle.Active)
	if len(r.platform.Claims()) != 0 {
		t.Fatal("a cancelled offboarding was claimed")
	}
}

func TestADateNearerThanTheMinimumWaitWaitsForAnOperator(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	r.platform.Offboard(acme, t0.Add(10*day))
	r.run()
	row := r.wantState(acme, clientlifecycle.Offboarding)
	if row.FailureCode != clientlifecycle.FailureDateTooNear {
		t.Fatalf("failure: %q", row.FailureCode)
	}
	r.advance(9 * day)
	if _, err := r.registry.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	r.run()
	r.wantState(acme, clientlifecycle.Offboarding)
	if err := r.registry.ConfirmPurgeDate(ctx, user(acme, manage), acme); codeOf(err) != "OPERATORS_ONLY" {
		t.Fatalf("a client's user confirmed: %v", err)
	}
	if err := r.registry.ConfirmPurgeDate(ctx, operator(), acme); err != nil {
		t.Fatal(err)
	}
	r.run()
	row = r.wantState(acme, clientlifecycle.Purged)
	proofs, _ := r.registry.Proofs(ctx, acme)
	if len(proofs) != 1 || proofs[0].ForcedBy != "usr_operator" {
		t.Fatalf("proof of a confirmed date: %+v", proofs)
	}
	_ = row
}

func TestTheActsThatCannotBeUndoneAskForTheClientsCode(t *testing.T) {
	r := newRig(t, rigOptions{})
	r.platform.Serve(acme)
	r.run()
	r.failExport.Store(true)
	r.platform.Offboard(acme, t0.Add(10*day))
	r.run()
	for _, act := range []string{"/acme/confirm-date", "/acme/purge-without-export"} {
		for _, body := range []string{`{}`, `{"confirm":""}`, `{"confirm":"beta"}`, `{"confirm":"ACME"}`} {
			if got := r.post(act, body); got != "422 CONFIRMATION_MISMATCH" {
				t.Errorf("%s with %s: %s", act, body, got)
			}
		}
	}
	if row := r.wantState(acme, clientlifecycle.Offboarding); row.DateConfirmedBy != "" || row.PurgeForcedBy != "" {
		t.Fatalf("confirmed by a wrong code: %+v", row)
	}
	const typed = `{"confirm":"acme"}`
	for _, c := range [][2]string{{"/acme/confirm-date", "200"}, {"/acme/confirm-date", "409 NOTHING_TO_CONFIRM"}, {"/acme/purge-without-export", "200"}} {
		if got := r.post(c[0], typed); got != c[1] {
			t.Errorf("%s: %s, want %s", c[0], got, c[1])
		}
	}
	if row := r.state(acme); row.DateConfirmedBy != "usr_operator" || row.PurgeForcedBy != "usr_operator" {
		t.Fatalf("after the right code: %+v", row)
	}
}

func TestTheReconcileOfTheAdminSectionAnswersItsCounts(t *testing.T) {
	r := newRig(t, rigOptions{})
	r.platform.Serve(acme)
	r.run()
	req := httptest.NewRequest(http.MethodPost, "/api/admin/clients/reconcile", http.NoBody)
	rec := httptest.NewRecorder()
	r.handler.ServeHTTP(rec, req)
	const want = `{"listed":1,"differences":0,"failures":0,"purges":0,"reports":0}`
	if got := strings.TrimSpace(rec.Body.String()); rec.Code != http.StatusOK || got != want {
		t.Fatalf("%d %s, want %s", rec.Code, got, want)
	}
}

func TestANearDateWaitsAlsoWhenAnotherRunClearedItsFailure(t *testing.T) {
	r := newRig(t, rigOptions{})
	r.platform.Serve(acme)
	r.run()
	r.platform.Offboard(acme, t0.Add(10*day))
	r.run()
	r.wantState(acme, clientlifecycle.Offboarding)
	// as the end of a suspension's run does that failed before
	if _, err := r.db.Pool().Exec(t.Context(), "UPDATE fw_clients SET failure_code = NULL, failure_at = NULL"); err != nil {
		t.Fatal(err)
	}
	r.advance(31 * day)
	r.run()
	if row := r.wantState(acme, clientlifecycle.Offboarding); row.FailureCode != clientlifecycle.FailureDateTooNear {
		t.Fatalf("failure: %q", row.FailureCode)
	}
	if _, err := r.db.Pool().Exec(t.Context(), "UPDATE fw_clients SET failure_code = 'HOOK_FAILED'"); err != nil {
		t.Fatal(err)
	}
	if err := r.registry.ConfirmPurgeDate(t.Context(), operator(), acme); err != nil {
		t.Fatal(err)
	}
	r.run()
	r.wantState(acme, clientlifecycle.Purged)
}

func TestAPurgeWaitsForItsExportUnlessAnOperatorSaysOtherwise(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	r.failExport.Store(true)
	r.platform.Offboard(acme, t0.Add(60*day))
	r.run()
	row := r.wantState(acme, clientlifecycle.Offboarding)
	if !row.ExportedAt.IsZero() {
		t.Fatal("a failed export was recorded as done")
	}
	r.at(row.PurgeAt)
	r.run()
	row = r.wantState(acme, clientlifecycle.Offboarding)
	if row.FailureCode != clientlifecycle.FailureExportNotDone || len(r.platform.Claims()) != 0 {
		t.Fatalf("the purge started without its export: %+v", row)
	}
	if err := r.registry.PurgeWithoutExport(ctx, operator(), acme); err != nil {
		t.Fatal(err)
	}
	if _, err := r.registry.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	r.run()
	r.wantState(acme, clientlifecycle.Purged)
}

func TestAClientTheplatformDeletesWithoutOffboardingIsHeld(t *testing.T) {
	r := newRig(t, rigOptions{})
	r.platform.Serve(acme)
	r.run()
	r.platform.Delete(acme)
	r.run()
	row := r.wantState(acme, clientlifecycle.Suspended)
	if row.FailureCode != clientlifecycle.FailureGoneWithoutOffboarding || row.PlatformStatus != clientlifecycle.PlatformGone {
		t.Fatalf("row: %+v", row)
	}
	if !strings.Contains(r.logs.String(), clientlifecycle.FailureGoneWithoutOffboarding) {
		t.Fatal("not logged")
	}
	// the code given to another client is refused while the old one holds it
	r.platform.Serve(acme)
	r.run()
	row = r.wantState(acme, clientlifecycle.Suspended)
	if !strings.Contains(r.logs.String(), clientlifecycle.FailureIdentifierReused) {
		t.Fatal("a reused code was not refused")
	}
}

func TestAClientThePlatformFindsAgainIsServedAgain(t *testing.T) {
	r := newRig(t, rigOptions{})
	r.platform.Serve(acme)
	r.run()
	for _, announced := range []bool{true, false} {
		r.platform.Delete(acme)
		r.run()
		r.wantState(acme, clientlifecycle.Suspended)
		r.platform.Restore(acme)
		if !announced {
			r.platform.DropAnnouncements()
			if _, err := r.registry.Reconcile(t.Context()); err != nil {
				t.Fatal(err)
			}
		}
		r.run()
		row := r.wantState(acme, clientlifecycle.Active)
		if row.FailureCode != "" || row.PlatformStatus != clientlifecycle.PlatformActive {
			t.Fatalf("announced %v: %+v", announced, row)
		}
	}
}

func TestASuspensionThatWaitsOutlivesTheFailureOfTheOnboarding(t *testing.T) {
	fails, closed := true, 0
	r := newRig(t, rigOptions{adopt: true, noExport: true, serving: []fw.ClientID{acme}, hooks: func(r *rig) error {
		if err := clientlifecycle.OnOnboard(r.registry, "prepare", func(_ context.Context, _ fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
			if fails {
				return s.Fail(usecase.MustErrorCode("NO_ROOM"), "There is no room."), nil
			}
			return s.Done(1), nil
		}); err != nil {
			return err
		}
		return clientlifecycle.OnSuspend(r.registry, "close", func(_ context.Context, _ fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
			closed++
			return s.Done(1), nil
		})
	}})
	r.platform.Suspend(acme)
	r.run()
	fails = false
	if _, err := r.registry.Reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.run()
	if row := r.wantState(acme, clientlifecycle.Suspended); row.Failures != 0 || row.PendingTransition != "" || closed != 1 {
		t.Fatalf("the suspension's hook ran %d times: %+v", closed, row)
	}
}

func TestAReturnThatWaitsIsOvertakenByTheNextSuspension(t *testing.T) {
	opened := 0
	r := newRig(t, rigOptions{adopt: true, noExport: true, serving: []fw.ClientID{acme}, hooks: func(r *rig) error {
		if err := clientlifecycle.OnOnboard(r.registry, "prepare", func(_ context.Context, _ fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
			return s.Done(1), nil
		}); err != nil {
			return err
		}
		return clientlifecycle.OnResume(r.registry, "open", func(_ context.Context, _ fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
			opened++
			return s.Done(1), nil
		})
	}})
	for _, next := range []func(fw.ClientID) string{r.platform.Suspend, r.platform.Serve, r.platform.Suspend} {
		next(acme)
		r.platform.DropAnnouncements()
		if _, err := r.registry.Reconcile(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	r.run()
	if row := r.wantState(acme, clientlifecycle.Suspended); opened != 0 || row.PendingTransition != "" {
		t.Fatalf("the return's hook ran %d times for a suspended client: %+v", opened, row)
	}
}

func TestAClientArrivesWhenTheHooksThatFailedAreGone(t *testing.T) {
	r := newRig(t, rigOptions{noExport: true, hooks: func(*rig) error { return nil }})
	r.platform.Serve(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Active)
	if _, err := r.db.Pool().Exec(t.Context(), "UPDATE fw_clients SET state = 'ONBOARDING', onboarded_at = NULL, run_transition = 'onboard', failure_code = 'NO_ROOM', failures = 5"); err != nil {
		t.Fatal(err)
	}
	if err := r.registry.RetryTransition(t.Context(), operator(), acme); err != nil {
		t.Fatal(err)
	}
	if row := r.wantState(acme, clientlifecycle.Active); row.FailureCode != "" || row.Failures != 0 || row.OnboardedAt.IsZero() {
		t.Fatalf("the client has not arrived: %+v", row)
	}
}

func TestAnExportUnderWayStopsWhenItsOffboardingIsCancelled(t *testing.T) {
	r := newRig(t, rigOptions{env: map[string]string{"LONGRUN_DELIVERY_BUDGET": "0s"}}) // a delivery for each step
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	r.platform.Offboard(acme, t0.Add(60*day))
	if _, err := r.platform.Announce(ctx); err != nil {
		t.Fatal(err)
	}
	run := r.wantState(acme, clientlifecycle.Offboarding).LatestExportRunID
	r.platform.CancelOffboarding(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Active)
	exports, _ := r.stores.Get("exports")
	if keys, err := objectstoreList(ctx, exports, "clients/acme/"); err != nil || len(keys) != 0 {
		t.Fatalf("the export went on after the clean-up: %v %v", keys, err)
	}
	if n := r.count("SELECT count(*) FROM fw_long_runs WHERE id = $1 AND error_code = 'OFFBOARDING_CANCELLED'", run); n != 1 {
		t.Fatalf("the export's run did not end")
	}
}

func TestTheReconcileFindsWhatAnAnnouncementWouldHaveSaid(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.platform.Serve(beta)
	r.platform.DropAnnouncements()
	out, err := r.registry.Reconcile(ctx)
	if err != nil || out.Listed != 2 || out.Differences != 2 {
		t.Fatalf("reconcile: %+v %v", out, err)
	}
	r.run()
	r.wantState(acme, clientlifecycle.Active)
	r.wantState(beta, clientlifecycle.Active)
	r.platform.Suspend(beta)
	r.platform.DropAnnouncements()
	if out, err = r.registry.Reconcile(ctx); err != nil || out.Differences != 1 {
		t.Fatalf("reconcile: %+v %v", out, err)
	}
	r.wantState(beta, clientlifecycle.Suspended)
	// a platform that cannot be reached changes nothing
	r.platform.Unreachable(true)
	if _, err := r.registry.Reconcile(ctx); err == nil {
		t.Fatal("a reconcile without the platform succeeded")
	}
	r.wantState(beta, clientlifecycle.Suspended)
}

func TestAnUnknownClientIsAskedAboutOnItsFirstRequest(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.platform.DropAnnouncements()
	if err := r.registry.Check(ctx, user(acme), false); codeOf(err) != clientlifecycle.CodeNotReady {
		t.Fatalf("the recheck did not find the client: %v", err)
	}
	r.wantState(acme, clientlifecycle.Onboarding)
	// a client the platform does not know is asked about once a minute, no more
	if err := r.registry.Check(ctx, user(beta), false); codeOf(err) != clientlifecycle.CodeNotServed {
		t.Fatal(err)
	}
	r.platform.Unreachable(true)
	if err := r.registry.Check(ctx, user(beta), false); codeOf(err) != clientlifecycle.CodeNotServed {
		t.Fatalf("a second question within the minute: %v", err)
	}
}

func TestAFailedTransitionIsStartedAgainThenWaitsForAnOperator(t *testing.T) {
	r := newRig(t, rigOptions{env: map[string]string{"CLIENT_LIFECYCLE_TRANSITION_ATTEMPTS": "2"}})
	ctx := t.Context()
	r.failOn.Store(true)
	r.platform.Serve(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Onboarding)
	for i := range 2 {
		if _, err := r.registry.Reconcile(ctx); err != nil {
			t.Fatal(err)
		}
		r.run()
		row := r.wantState(acme, clientlifecycle.Onboarding)
		if row.Failures != i+1 || row.FailureCode != "WELCOME_FAILED" {
			t.Fatalf("pass %d: %+v", i, row)
		}
	}
	row := r.state(acme)
	if row.RunID != "" {
		t.Fatalf("started again past the attempts: %+v", row)
	}
	r.failOn.Store(false)
	if err := r.registry.RetryTransition(ctx, operator(), acme); err != nil {
		t.Fatal(err)
	}
	r.run()
	r.wantState(acme, clientlifecycle.Active)
}

func TestEachRunsForTheActiveClientsOnly(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.platform.Serve(beta)
	r.run()
	r.platform.Suspend(beta)
	r.run()
	var seen []string
	results, err := clientlifecycle.Each(ctx, r.registry, slog.New(slog.DiscardHandler), fw.ContextFor(fw.PlatformClient),
		func(_ context.Context, cx fw.Context) (int, error) {
			seen = append(seen, cx.Client().String())
			return 1, nil
		})
	if err != nil || len(results) != 1 || !slices.Equal(seen, []string{"acme"}) {
		t.Fatalf("Each: %v %v %v", seen, results, err)
	}
	only, err := r.registry.OnlyActive(ctx, []fw.ClientID{beta, acme})
	if err != nil || !slices.Equal(only, []fw.ClientID{acme}) {
		t.Fatalf("OnlyActive: %v %v", only, err)
	}
}

func TestClientsNamedInCodeAreOnboardedAtStartUp(t *testing.T) {
	r := newRig(t, rigOptions{static: []fw.ClientID{acme, beta}})
	r.wantState(acme, clientlifecycle.Active)
	r.wantState(beta, clientlifecycle.Active)
	if r.onboarded.Load() != 2 {
		t.Fatalf("onboarding hooks: %d", r.onboarded.Load())
	}
	if err := r.registry.Check(t.Context(), user(acme), false); err != nil {
		t.Fatal(err)
	}
	if err := r.registry.ConnectPlatform(nil, "orders", "https://x.test/fc/dispatch/client-lifecycle"); err == nil {
		t.Fatal("a static registry was connected to the platform")
	}
}

func TestAdoptExistingWritesTheFirstListingActive(t *testing.T) {
	// acme exists on the platform before the application starts: the module's first listing (its
	// fill loop, which newRig waits for) holds it, and adopts it.
	r := newRig(t, rigOptions{adopt: true, serving: []fw.ClientID{acme}})
	ctx := t.Context()
	r.platform.DropAnnouncements()
	if out, err := r.registry.Reconcile(ctx); err != nil {
		t.Fatal(err)
	} else if out.Differences != 0 {
		t.Fatalf("the first listing already wrote it: differences=%d", out.Differences)
	}
	if err := r.registry.Check(ctx, user(acme), false); err != nil {
		t.Fatalf("an adopted client is not served at once: %v", err)
	}
	r.run()
	row := r.wantState(acme, clientlifecycle.Active)
	if row.OnboardedAt.IsZero() || r.onboarded.Load() != 1 {
		t.Fatalf("the adopted client's hooks did not run behind it: %+v", row)
	}
	// once filled, a new client is onboarded as usual
	r.platform.Serve(beta)
	if _, err := r.platform.Announce(ctx); err != nil {
		t.Fatal(err)
	}
	r.wantState(beta, clientlifecycle.Onboarding)
}

func TestAStartedExportIsTheCallersClientsOnly(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	if _, err := r.registry.StartExport(ctx, user(acme)); codeOf(err) != "PERMISSION_REQUIRED" {
		t.Fatalf("an export without the permission: %v", err)
	}
	id, err := r.registry.StartExport(ctx, user(acme, exportPerm))
	if err != nil {
		t.Fatal(err)
	}
	r.run()
	view, found, err := r.registry.LatestExport(ctx, user(acme))
	if err != nil || !found || view.Run.ID != id || view.Run.State != longrun.Succeeded {
		t.Fatalf("export: %+v %v %v", view, found, err)
	}
	if _, found, _ := r.registry.LatestExport(ctx, user(beta)); found {
		t.Fatal("another client sees the export")
	}
}

func TestStartUpRefusesAPrefixWithoutTheClientSegment(t *testing.T) {
	_, err := tryRig(t, rigOptions{hooks: func(r *rig) error { return nil }, prefix: func(c fw.ClientID) string { return "all/" }})
	if err == nil || !strings.Contains(err.Error(), "whole segment") {
		t.Fatalf("start-up: %v", err)
	}
}

// An application that declared protected fields and built the lifecycle without the protector
// would purge a client, report it erased and leave its data key: start-up refuses it.
func TestStartUpRefusesProtectedFieldsWithoutTheProtector(t *testing.T) {
	_, err := tryRig(t, rigOptions{noProtector: true})
	if err == nil || !strings.Contains(err.Error(), "clientlifecycle.WithProtector") {
		t.Fatalf("start-up: %v", err)
	}
	if _, ok := errors.AsType[*fw.StartupError](err); !ok {
		t.Fatalf("start-up error is %T, want *fw.StartupError", err)
	}
}

// Static clients are never offboarded, so no purge runs and no key is left behind.
func TestStartUpAllowsStaticClientsWithoutTheProtector(t *testing.T) {
	if _, err := tryRig(t, rigOptions{noProtector: true, static: []fw.ClientID{fw.MustClientID("acme")}}); err != nil {
		t.Fatalf("start-up: %v", err)
	}
}

type wrappedSource struct {
	base clientlifecycle.Source
	list func(ctx context.Context, base clientlifecycle.Source) ([]clientlifecycle.PlatformState, error)
	one  func(ctx context.Context, base clientlifecycle.Source, platformID string) (clientlifecycle.PlatformState, bool, error)
}

func (w *wrappedSource) List(ctx context.Context) ([]clientlifecycle.PlatformState, error) {
	if w.list != nil {
		return w.list(ctx, w.base)
	}
	return w.base.List(ctx)
}

func (w *wrappedSource) One(ctx context.Context, platformID string) (clientlifecycle.PlatformState, bool, error) {
	if w.one != nil {
		return w.one(ctx, w.base, platformID)
	}
	return w.base.One(ctx, platformID)
}

func (w *wrappedSource) Claim(ctx context.Context, offboardingID string) (clientlifecycle.ClaimAnswer, error) {
	return w.base.Claim(ctx, offboardingID)
}

func (w *wrappedSource) Report(ctx context.Context, offboardingID string, proof clientlifecycle.Proof) (time.Time, error) {
	return w.base.Report(ctx, offboardingID, proof)
}

func TestReconcileDoesNotMarkAClientArrivingDuringListingGone(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Active)

	base := r.registry.Source()
	var oneCalls atomic.Int32
	ws := &wrappedSource{
		base: base,
		list: func(ctx context.Context, inner clientlifecycle.Source) ([]clientlifecycle.PlatformState, error) {
			// Snapshot taken before beta exists on the platform.
			snapshot, err := inner.List(ctx)
			if err != nil {
				return nil, err
			}
			// While List is in flight, beta is enabled and announced into fw_clients.
			r.platform.Serve(beta)
			if _, err := r.platform.Announce(ctx); err != nil {
				return nil, err
			}
			return snapshot, nil
		},
		one: func(ctx context.Context, inner clientlifecycle.Source, platformID string) (clientlifecycle.PlatformState, bool, error) {
			oneCalls.Add(1)
			return inner.One(ctx, platformID)
		},
	}
	if err := r.registry.ConnectPlatform(ws, "orders", clientlifecycletest.Target("orders")); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = r.registry.ConnectPlatform(base, "orders", clientlifecycletest.Target("orders")) }()

	if _, err := r.registry.Reconcile(ctx); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	// One was called once for beta's announcement, never as a missing-from-list confirmation.
	if got := oneCalls.Load(); got != 1 {
		t.Fatalf("expected 1 One call (announcement only), got %d", got)
	}
	row := r.wantState(beta, clientlifecycle.Onboarding)
	if row.PlatformStatus != clientlifecycle.PlatformActive || row.FailureCode != "" {
		t.Fatalf("beta was altered by reconcile: %+v", row)
	}
	r.run()
	row = r.wantState(beta, clientlifecycle.Active)
	if row.PlatformStatus != clientlifecycle.PlatformActive || row.FailureCode != "" {
		t.Fatalf("beta after onboarding: %+v", row)
	}
}

func TestReconcileConfirmsWithOneBeforeMarkingAClientGone(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.platform.Serve(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Active)

	base := r.registry.Source()
	var failOne atomic.Bool
	ws := &wrappedSource{
		base: base,
		list: func(ctx context.Context, inner clientlifecycle.Source) ([]clientlifecycle.PlatformState, error) {
			// Simulate a listing that omits acme transiently.
			return nil, nil
		},
		one: func(ctx context.Context, inner clientlifecycle.Source, platformID string) (clientlifecycle.PlatformState, bool, error) {
			if failOne.Load() {
				return clientlifecycle.PlatformState{}, false, errors.New("temporary platform error")
			}
			return inner.One(ctx, platformID)
		},
	}
	if err := r.registry.ConnectPlatform(ws, "orders", clientlifecycletest.Target("orders")); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = r.registry.ConnectPlatform(base, "orders", clientlifecycletest.Target("orders")) }()

	// 1. Omitted from List, but One confirms acme is still ACTIVE at the same revision.
	out, err := r.registry.Reconcile(ctx)
	if err != nil {
		t.Fatalf("reconcile when One confirms active: %v", err)
	}
	if out.Differences != 0 {
		t.Fatalf("expected 0 differences, got %+v", out)
	}
	row := r.wantState(acme, clientlifecycle.Active)
	if row.PlatformStatus != clientlifecycle.PlatformActive || row.FailureCode != "" {
		t.Fatalf("acme after confirmed-active reconcile: %+v", row)
	}

	// 2. Omitted from List, and One errors: partial reconcile, acme stays ACTIVE (not GONE).
	failOne.Store(true)
	if _, err := r.registry.Reconcile(ctx); err == nil {
		t.Fatal("expected partial error when One fails")
	}
	row = r.wantState(acme, clientlifecycle.Active)
	if row.PlatformStatus != clientlifecycle.PlatformActive || row.FailureCode != "" {
		t.Fatalf("acme after One error: %+v", row)
	}
	failOne.Store(false)

	// 3. Omitted from List, and One returns a newer state (SUSPENDED): applied cleanly.
	r.platform.Suspend(acme)
	r.platform.DropAnnouncements()
	out, err = r.registry.Reconcile(ctx)
	if err != nil {
		t.Fatalf("reconcile when One returns suspended: %v", err)
	}
	if out.Differences != 1 {
		t.Fatalf("expected 1 difference, got %+v", out)
	}
	row = r.wantState(acme, clientlifecycle.Suspended)
	if row.PlatformStatus != clientlifecycle.PlatformSuspended || row.FailureCode != "" {
		t.Fatalf("acme after confirmed-suspended reconcile: %+v", row)
	}

	// 4. Actually deleted on the platform: One returns found=false -> marked GONE.
	r.platform.Serve(acme)
	r.run()
	r.wantState(acme, clientlifecycle.Active)
	r.platform.Delete(acme)
	r.platform.DropAnnouncements()
	out, err = r.registry.Reconcile(ctx)
	if err != nil {
		t.Fatalf("reconcile after delete: %v", err)
	}
	if out.Differences != 1 {
		t.Fatalf("expected 1 difference after delete, got %+v", out)
	}
	row = r.wantState(acme, clientlifecycle.Suspended)
	if row.PlatformStatus != clientlifecycle.PlatformGone || row.FailureCode != clientlifecycle.FailureGoneWithoutOffboarding {
		t.Fatalf("acme after confirmed delete: %+v", row)
	}
}
