package flagsadmin_test

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/flags/flagsadmin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

var (
	opFlag     = flags.Bool("samples.enabled", false).Governance(flags.GovernanceOperatorsOnly)
	clientFlag = flags.Bool("haul-link.auto-dispatch", false).Governance(flags.GovernanceClientManaged)
)

type headerResolver struct{}

func (headerResolver) Resolve(r *http.Request) (fw.Context, error) {
	header, ok := r.Header["X-Perms"]
	if !ok {
		return fw.Context{}, httpfw.Unauthenticated("not signed in")
	}
	var perms []fw.Permission
	for p := range strings.SplitSeq(strings.Join(header, ","), ",") {
		if p = strings.TrimSpace(p); p != "" {
			perms = append(perms, fw.MustPermission(p))
		}
	}
	client := r.Header.Get("X-Client")
	if client == "" {
		client = "acme"
	}
	cx := fw.ContextFor(fw.MustClientID(client)).
		WithPrincipalOfKind(fw.MustPrincipalID("prn_TEST"), fw.PrincipalUser).
		WithPermissions(perms...)
	if tier := r.Header.Get("X-Tier"); tier != "" {
		cx = cx.WithTier(tier)
	}
	return cx, nil
}

func TestOperatorsOnlyConflictsCatchManagePermissionAndWildcards(t *testing.T) {
	app := fw.New("flags-conflict-test")
	web := httpfw.Declare(app)
	appCode := fw.MustApplicationCode("haul")
	adm := admin.Declare(web, appCode)
	flagsadmin.Declare(adm)
	sections := adm.Sections()

	// Client-managed role with view + manage-client is safe!
	safe := []string{flagsadmin.View(appCode), flagsadmin.ManageClient(appCode)}
	if conflicts := admin.OperatorsOnlyConflicts(sections, safe); len(conflicts) != 0 {
		t.Fatalf("expected no conflicts for client-managed permissions, got %v", conflicts)
	}

	// Client-managed role with direct manage OR wildcards MUST fail startup/sync check!
	for _, bad := range [][]string{
		{flagsadmin.Manage(appCode)},
		{"haul:admin:flags:*"},
		{"haul:admin:*:*"},
	} {
		conflicts := admin.OperatorsOnlyConflicts(sections, bad)
		if len(conflicts) == 0 {
			t.Fatalf("expected operators-only conflict for %v, got none", bad)
		}
	}
}

func TestFlagsAdminGovernanceLockingAndSimulation(t *testing.T) {
	app := fw.New("flags-admin-test",
		fw.WithEnvironment(map[string]string{"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0"}),
		fw.WithOutput(io.Discard, io.Discard),
	)
	web := httpfw.Declare(app)
	appCode := fw.MustApplicationCode("haul")
	adm := admin.Declare(web, appCode)
	fa := flagsadmin.Declare(adm)

	f, _ := flags.NewFakeFlags(opFlag.Definition(), clientFlag.Definition())
	var handler http.Handler
	run, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		skeleton, err := adm.Build(b)
		if err != nil {
			return nil, err
		}
		rt := httpfw.NewRoutes("flags-admin")
		fa.Build(rt, f)
		srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{skeleton, rt}, httpfw.WithResolver(headerResolver{}))
		if err != nil {
			return nil, err
		}
		handler = srv.Handler()
		return nil, nil
	})
	if err != nil {
		t.Fatalf("app.Start: %v", err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })

	do := func(method, path string, body any, client, tier string, perms ...string) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			buf.Write(raw)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Client", client)
		if tier != "" {
			req.Header.Set("X-Tier", tier)
		}
		req.Header.Set("X-Perms", strings.Join(perms, ","))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	// 1. Client admin sees only CLIENT_MANAGED flags.
	rec := do("GET", "/api/admin/flags", nil, "acme", "CLIENT", flagsadmin.View(appCode))
	if rec.Code != http.StatusOK {
		t.Fatalf("client list status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var list flagsadmin.FlagList
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatalf("unmarshal list: %v", err)
	}
	if len(list.Items) != 1 || list.Items[0].Key != clientFlag.Key() {
		t.Fatalf("expected only client-managed flag, got %+v", list.Items)
	}

	// 2. Client admin can toggle their own client on CLIENT_MANAGED flag.
	bvTrue := flagsadmin.BoolValue(true)
	bvFalse := flagsadmin.BoolValue(false)
	rec = do("PUT", "/api/admin/flags/"+clientFlag.Key()+"/clients/acme",
		flagsadmin.ClientOverrideBody{Value: &bvTrue, SetValue: true},
		"acme", "CLIENT", flagsadmin.ManageClient(appCode))
	if rec.Code != http.StatusOK {
		t.Fatalf("client override status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if !f.Enabled(fw.ContextFor(fw.MustClientID("acme")), clientFlag) {
		t.Fatal("expected acme flag to be enabled immediately")
	}

	// 3. Client admin CANNOT edit another client -> 403 CLIENT_FORBIDDEN.
	rec = do("PUT", "/api/admin/flags/"+clientFlag.Key()+"/clients/beta",
		flagsadmin.ClientOverrideBody{Value: &bvTrue, SetValue: true},
		"acme", "CLIENT", flagsadmin.ManageClient(appCode))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 cross-client, got %d (%s)", rec.Code, rec.Body.String())
	}

	// 4. Client admin CANNOT edit OPERATORS_ONLY flag -> 403 FLAG_OPERATORS_ONLY.
	rec = do("PUT", "/api/admin/flags/"+opFlag.Key()+"/clients/acme",
		flagsadmin.ClientOverrideBody{Value: &bvTrue, SetValue: true},
		"acme", "CLIENT", flagsadmin.ManageClient(appCode))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 operators-only, got %d (%s)", rec.Code, rec.Body.String())
	}

	// 5. Operator locks acme's override on clientFlag -> client admin is now blocked with 403 FLAG_LOCKED.
	locked := true
	rec = do("PUT", "/api/admin/flags/"+clientFlag.Key()+"/clients/acme",
		flagsadmin.ClientOverrideBody{Value: &bvFalse, SetValue: true, Locked: &locked},
		"_platform", fw.TierAnchor, flagsadmin.ManageClient(appCode), flagsadmin.Manage(appCode))
	if rec.Code != http.StatusOK {
		t.Fatalf("operator lock status = %d, body = %s", rec.Code, rec.Body.String())
	}
	rec = do("PUT", "/api/admin/flags/"+clientFlag.Key()+"/clients/acme",
		flagsadmin.ClientOverrideBody{Value: &bvTrue, SetValue: true},
		"acme", "CLIENT", flagsadmin.ManageClient(appCode))
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "FLAG_LOCKED") {
		t.Fatalf("expected 403 FLAG_LOCKED, got %d (%s)", rec.Code, rec.Body.String())
	}

	// 6. Operator can flip master kill switch and simulate evaluation.
	killed := true
	rec = do("PATCH", "/api/admin/flags/"+clientFlag.Key(),
		flagsadmin.UpdateFlagBody{Killed: &killed},
		"_platform", fw.TierAnchor, flagsadmin.Manage(appCode))
	if rec.Code != http.StatusOK {
		t.Fatalf("operator patch status = %d, body = %s", rec.Code, rec.Body.String())
	}
	rec = do("POST", "/api/admin/flags/"+clientFlag.Key()+"/simulate",
		flagsadmin.SimulateBody{Client: "acme"},
		"_platform", fw.TierAnchor, flagsadmin.Manage(appCode))
	if rec.Code != http.StatusOK {
		t.Fatalf("simulate status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var sim flagsadmin.SimulateResult
	if err := json.Unmarshal(rec.Body.Bytes(), &sim); err != nil {
		t.Fatalf("unmarshal sim: %v", err)
	}
	if sim.Reason != string(flags.ReasonKilled) || sim.Value.Any() != false {
		t.Fatalf("expected KILLED false, got %+v", sim)
	}
}
