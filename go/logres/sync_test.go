package logres_test

import (
	"slices"
	"strings"
	"testing"

	"seroni.logres.io/go/logres"
)

var allResources = []string{"roles", "event-types", "connections", "dispatch-pools", "subscriptions", "processes", "scheduled-jobs", "docs"}

func ordersDefinitions(d *logres.Declared) {
	d.Definitions("orders").
		EventType("orders:sales:order:placed", "Order placed", "A customer placed an order.").
		Permission("orders:sales:order:read", "Read orders").
		Permission("orders:sales:order:write", "Write orders").
		Permission("orders:sales:order:orphan", "Granted by no role").
		Role(logres.NewRole("clerk", "orders:sales:order:read", "orders:sales:order:write")).
		Connection("main", "Main").
		DispatchPool(logres.DispatchPool{Code: "fast", Name: "Fast", RateLimit: 300, Concurrency: 5}).
		Subscription(logres.NewSubscription("on-placed", "On placed", "https://orders.example.com/hooks/placed", "orders:sales:order:placed").
			ViaConnection("main").InPool("fast").WithMode(logres.DeliverBlockOnError)).
		Process(logres.Process{Code: "orders:sales:checkout", Name: "Checkout", Body: "graph TD; A-->B", Tags: []string{"sales"}}).
		ScheduledJob(logres.NewScheduledJob("nightly", "Nightly", "0 0 2 * * *").Tracking(true)).
		Docs("guide", "# Guide\ntext")
}

func syncRig(t *testing.T, o rigOptions) *rig {
	t.Helper()
	o.define = ordersDefinitions
	return startRig(t, o)
}

func TestApplySendsEveryCategoryInDependencyOrderWithRemoveUnlistedOff(t *testing.T) {
	r := syncRig(t, rigOptions{})
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatal(err)
	}
	if got := r.platform.syncedResources(); !slices.Equal(got, allResources) {
		t.Fatalf("synced %v, want %v", got, allResources)
	}
	for _, req := range r.platform.syncs() {
		if !strings.HasPrefix(req.path, "/api/applications/orders/") || !strings.HasPrefix(req.header.Get("Authorization"), "Bearer ") {
			t.Errorf("request %s %v", req.path, req.header)
		}
		if strings.Contains(req.query, "removeUnlisted=true") {
			t.Errorf("%s: removeUnlisted was set: %q", req.path, req.query)
		}
	}
	jobs, _ := r.platform.syncOf("scheduled-jobs")
	if jobs.json(t)["archiveUnlisted"] == true {
		t.Error("archiveUnlisted was set")
	}
	if report.Mode != logres.SyncApply || report.HasFailures() || len(report.Categories) != 8 {
		t.Fatalf("report %+v", report)
	}
	order := []logres.Category{
		logres.CategoryRoles, logres.CategoryEventTypes, logres.CategoryConnections, logres.CategoryDispatchPools,
		logres.CategorySubscriptions, logres.CategoryProcesses, logres.CategoryScheduledJobs, logres.CategoryDocs,
	}
	for i, c := range report.Categories {
		if c.Category != order[i] || c.Outcome != logres.OutcomeSynced {
			t.Errorf("category %d: %+v", i, c)
		}
	}
	roles, _ := report.Of(logres.CategoryRoles)
	if roles.Created != 1 || len(roles.Codes) != 1 || roles.Codes[0] != "clerk" {
		t.Errorf("roles %+v", roles)
	}
}

func TestTheBodiesCarryTheDeclaredDefinitions(t *testing.T) {
	r := syncRig(t, rigOptions{})
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatal(err)
	}
	body := func(resource, list string) map[string]any {
		req, ok := r.platform.syncOf(resource)
		if !ok {
			t.Fatalf("no sync of %s", resource)
		}
		return req.json(t)[list].([]any)[0].(map[string]any)
	}
	role := body("roles", "roles")
	perms := role["permissions"].([]any)
	if role["name"] != "clerk" || len(perms) != 2 || perms[0] != "orders:sales:order:read" || perms[1] != "orders:sales:order:write" {
		t.Errorf("role %v: the orphan permission is not sent at all", role)
	}
	if et := body("event-types", "eventTypes"); et["code"] != "orders:sales:order:placed" || et["name"] != "Order placed" || et["description"] != "A customer placed an order." {
		t.Errorf("event type %v", et)
	}
	if c := body("connections", "connections"); c["code"] != "main" {
		t.Errorf("connection %v", c)
	}
	pool := body("dispatch-pools", "pools")
	if pool["code"] != "fast" || pool["rateLimit"] != float64(300) || pool["concurrency"] != float64(5) {
		t.Errorf("pool %v", pool)
	}
	sub := body("subscriptions", "subscriptions")
	if sub["code"] != "on-placed" || sub["target"] != "https://orders.example.com/hooks/placed" || sub["connectionCode"] != "main" ||
		sub["dispatchPoolCode"] != "fast" || sub["mode"] != "BLOCK_ON_ERROR" {
		t.Errorf("subscription %v", sub)
	}
	if _, has := sub["sharedConnection"]; has {
		t.Errorf("sharedConnection was sent for an application connection: %v", sub)
	}
	bindings := sub["eventTypes"].([]any)
	if len(bindings) != 1 || bindings[0].(map[string]any)["eventTypeCode"] != "orders:sales:order:placed" {
		t.Errorf("bindings %v", bindings)
	}
	if p := body("processes", "processes"); p["code"] != "orders:sales:checkout" || p["body"] != "graph TD; A-->B" {
		t.Errorf("process %v", p)
	}
	job := body("scheduled-jobs", "jobs")
	crons := job["crons"].([]any)
	if job["code"] != "nightly" || crons[0] != "0 0 2 * * *" || job["tracksCompletion"] != true {
		t.Errorf("job %v", job)
	}
	if _, has := job["clientId"]; has {
		t.Errorf("clientId was sent: %v", job)
	}
	if d := body("docs", "docs"); d["slug"] != "guide" || d["content"] != "# Guide\ntext" {
		t.Errorf("doc %v", d)
	}
	if !r.logs.has("no role grants it; permissions reach the platform only through roles, so it is not sent permission=orders:sales:order:orphan") {
		t.Errorf("no warning about the orphan permission:\n%s", r.logs.all())
	}
}

func TestASharedConnectionAndTheOtherFieldsOfASubscriptionAreSent(t *testing.T) {
	r := startRig(t, rigOptions{define: func(d *logres.Declared) {
		s := logres.NewSubscription("s", "S", "https://x.example/h", "orders:a:b:c").ViaSharedConnection("hub").WithDescription("desc")
		s.MaxRetries, s.TimeoutSeconds, s.DataOnly = 5, 20, true
		d.Definitions("m").Subscription(s)
	}})
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatal(err)
	}
	req, _ := r.platform.syncOf("subscriptions")
	sub := req.json(t)["subscriptions"].([]any)[0].(map[string]any)
	if sub["connectionCode"] != "hub" || sub["sharedConnection"] != true || sub["maxRetries"] != float64(5) || sub["timeoutSeconds"] != float64(20) ||
		sub["dataOnly"] != true || sub["description"] != "desc" {
		t.Fatalf("subscription %v", sub)
	}
}

func TestAJobsPayloadAndOptionsAreSent(t *testing.T) {
	r := startRig(t, rigOptions{define: func(d *logres.Declared) {
		j := logres.NewScheduledJob("j", "J", "0 0 2 * * *").InZone("Africa/Johannesburg").AllowingConcurrent(true)
		j.Payload = map[string]any{"full": true}
		j.TimeoutSeconds, j.DeliveryMaxAttempts, j.TargetURL = 60, 4, "https://orders.example.com/jobs"
		d.Definitions("m").ScheduledJob(j)
	}})
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatal(err)
	}
	req, _ := r.platform.syncOf("scheduled-jobs")
	job := req.json(t)["jobs"].([]any)[0].(map[string]any)
	payload, _ := job["payload"].(map[string]any)
	if job["timezone"] != "Africa/Johannesburg" || job["concurrent"] != true || payload["full"] != true || job["timeoutSeconds"] != float64(60) ||
		job["deliveryMaxAttempts"] != float64(4) || job["targetUrl"] != "https://orders.example.com/jobs" {
		t.Fatalf("job %v", job)
	}
}

func TestADryRunWritesNothingAndDoesNotEvenCallTheSyncEndpoints(t *testing.T) {
	r := syncRig(t, rigOptions{})
	r.platform.clear()
	report, err := r.fc.Sync(t.Context(), logres.SyncDryRun)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(r.platform.requests()); n != 0 {
		t.Fatalf("%d requests in a dry run", n)
	}
	roles, _ := report.Of(logres.CategoryRoles)
	subs, _ := report.Of(logres.CategorySubscriptions)
	ets, _ := report.Of(logres.CategoryEventTypes)
	if report.Mode != logres.SyncDryRun || roles.Outcome != logres.OutcomeWouldSync || len(roles.Codes) != 1 || roles.Codes[0] != "clerk" ||
		subs.Codes[0] != "on-placed" || ets.Sent != 1 {
		t.Fatalf("report %+v", report)
	}
	found := false
	for _, l := range report.Describe() {
		found = found || (strings.Contains(l, "WOULD_SYNC") && strings.Contains(l, "clerk"))
	}
	if !found {
		t.Fatalf("describe %v", report.Describe())
	}
}

func TestAFailingCategoryDoesNotStopTheOthersAndEveryFailureIsReported(t *testing.T) {
	p := newFakePlatform(t)
	// not 5xx: fcsdk retries those inside the call, where the Java SDK retries 408, 429, 502, 503 and 504
	p.respond("event-types", 422, `{"error":"boom"}`)
	p.respond("connections", 400, `{"error":"bad connection"}`)
	p.respond("scheduled-jobs", 409, `{"error":"scheduler down"}`)
	r := syncRig(t, rigOptions{platform: p})
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	var se *logres.SyncError
	if !asSyncError(err, &se) {
		t.Fatalf("err = %v", err)
	}
	if got := p.syncedResources(); !slices.Equal(got, allResources) {
		t.Fatalf("every category is attempted, in order: %v", got)
	}
	var failed []logres.Category
	for _, c := range report.Categories {
		if c.Outcome == logres.OutcomeFailed {
			failed = append(failed, c.Category)
			if c.Message == "" {
				t.Errorf("%v failed without a message", c.Category)
			}
		}
	}
	if !slices.Equal(failed, []logres.Category{logres.CategoryEventTypes, logres.CategoryConnections, logres.CategoryScheduledJobs}) {
		t.Fatalf("failed %v", failed)
	}
	for _, c := range []logres.Category{logres.CategoryRoles, logres.CategoryDispatchPools, logres.CategorySubscriptions, logres.CategoryProcesses} {
		if got, _ := report.Of(c); got.Outcome != logres.OutcomeSynced {
			t.Errorf("%v: %v", c, got.Outcome)
		}
	}
	for _, want := range []string{"EVENT_TYPES", "CONNECTIONS", "SCHEDULED_JOBS"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q lacks %s", err, want)
		}
	}
	if se == nil || !se.Report.HasFailures() {
		t.Error("the error's report")
	}
}

func TestRefusedCredentialsFailEveryCategoryWithoutLosingTheReport(t *testing.T) {
	p := newFakePlatform(t)
	r := syncRig(t, rigOptions{platform: p})
	p.failTokens(401)
	r.fc.Client().ClearToken()
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err == nil {
		t.Fatal("no error")
	}
	n := 0
	for _, c := range report.Categories {
		if c.Outcome == logres.OutcomeFailed {
			n++
		}
	}
	if n != 8 {
		t.Fatalf("%d failed categories, want 8", n)
	}
	if got, _ := report.Of(logres.CategoryRoles); !strings.Contains(got.Message, "token") {
		t.Errorf("message %q", got.Message)
	}
	if len(p.syncs()) != 0 {
		t.Error("sync endpoints were called without a token")
	}
}

func TestAClientManagedRoleIsSentWithTheFlagAndAnotherRoleWithout(t *testing.T) {
	r := startRig(t, rigOptions{define: func(d *logres.Declared) {
		d.Definitions("orders").
			Permission("orders:sales:order:read", "Read orders").
			Role(logres.NewRole("operator", "orders:sales:order:read").
				WithDisplayName("Operator").WithClientManaged().WithDescription("Runs the day's orders.")).
			Role(logres.NewRole("auditor", "orders:sales:order:read"))
	}})
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatal(err)
	}
	req, ok := r.platform.syncOf("roles")
	if !ok {
		t.Fatal("no sync of roles")
	}
	sent := req.json(t)["roles"].([]any)
	operator, auditor := sent[0].(map[string]any), sent[1].(map[string]any)
	// a later With... copy keeps the flag
	if operator["name"] != "operator" || operator["displayName"] != "Operator" || operator["description"] != "Runs the day's orders." ||
		operator["clientManaged"] != true {
		t.Errorf("operator %v: want clientManaged true", operator)
	}
	// not marked: the flag is left off, which the platform stores as false
	if _, has := auditor["clientManaged"]; auditor["name"] != "auditor" || has {
		t.Errorf("auditor %v: want no clientManaged", auditor)
	}
}

func TestARoleIsNotClientManagedUnlessMarked(t *testing.T) {
	if logres.NewRole("clerk").ClientManaged {
		t.Error("a new role is client-managed")
	}
	if !logres.NewRole("clerk").WithClientManaged().WithDisplayName("Clerk").ClientManaged {
		t.Error("WithClientManaged did not mark the role, or a later copy lost it")
	}
}

func TestNothingDeclaredMeansNothingIsSent(t *testing.T) {
	r := startRig(t, rigOptions{})
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil || len(r.platform.syncs()) != 0 {
		t.Fatalf("%v, %d syncs", err, len(r.platform.syncs()))
	}
	for _, c := range report.Categories {
		if c.Outcome != logres.OutcomeSkipped {
			t.Errorf("%v: %v", c.Category, c.Outcome)
		}
	}
}

func TestPermissionsAloneAreNotSentBecauseOnlyRolesCarryThem(t *testing.T) {
	r := startRig(t, rigOptions{define: func(d *logres.Declared) { d.Definitions("orders").Permission("orders:sales:order:read", "Read") }})
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil || len(r.platform.syncs()) != 0 {
		t.Fatalf("%v, %d syncs", err, len(r.platform.syncs()))
	}
}

func TestSyncingIsRepeatable(t *testing.T) {
	r := syncRig(t, rigOptions{})
	for range 2 {
		if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(r.platform.syncs()); n != 16 {
		t.Fatalf("%d sync calls, want 16", n)
	}
}

func TestSyncWhileDisabledIsRefused(t *testing.T) {
	r := startRig(t, rigOptions{env: map[string]string{"LOGRES_ENABLED": "false"}})
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err == nil || !strings.Contains(err.Error(), "disabled") {
		t.Fatalf("%v", err)
	}
}

func TestADocumentationPageIsSyncedWhereJavaSkipsItsDocs(t *testing.T) {
	// divergence from Java, recorded in the guide: fcsdk has the docs category, the Java SDK has not
	r := syncRig(t, rigOptions{})
	report, _ := r.fc.Sync(t.Context(), logres.SyncApply)
	if docs, _ := report.Of(logres.CategoryDocs); docs.Outcome != logres.OutcomeSynced {
		t.Fatalf("docs %+v", docs)
	}
}

func TestDescribeFormatsEachOutcome(t *testing.T) {
	for _, c := range []struct {
		r    logres.CategoryResult
		want string
	}{
		{logres.CategoryResult{Category: logres.CategoryRoles, Outcome: logres.OutcomeSynced, Sent: 2, Created: 1, Updated: 1}, "ROLES           SYNCED     sent=2 created=1 updated=1 deleted=0"},
		{logres.CategoryResult{Category: logres.CategoryEventTypes, Outcome: logres.OutcomeWouldSync, Sent: 2, Codes: []string{"a", "b"}}, "EVENT_TYPES     WOULD_SYNC would send 2: a, b"},
		{logres.CategoryResult{Category: logres.CategoryDocs, Outcome: logres.OutcomeSkipped}, "DOCS            SKIPPED"},
		{logres.CategoryResult{Category: logres.CategoryConnections, Outcome: logres.OutcomeFailed, Message: "boom"}, "CONNECTIONS     FAILED     - boom"},
	} {
		if got := c.r.Describe(); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
}

// --- the sync command -----------------------------------------------------------------------

func TestTheSyncCommandWithoutArgumentsApplies(t *testing.T) {
	r := startRig(t, rigOptions{args: []string{"sync"}, define: ordersDefinitions})
	if r.exit != 0 || !slices.Equal(r.platform.syncedResources(), allResources) {
		t.Fatalf("exit %d, synced %v", r.exit, r.platform.syncedResources())
	}
	if out := r.out.String(); !strings.Contains(out, "SYNCED") || !strings.Contains(out, "sync complete") {
		t.Fatalf("output:\n%s", out)
	}
}

func TestTheSyncCommandDryRunReportsAndSendsNothingNotEvenAToken(t *testing.T) {
	r := startRig(t, rigOptions{args: []string{"sync", "--dry-run"}, define: ordersDefinitions})
	out := r.out.String()
	if r.exit != 0 || !strings.Contains(out, "WOULD_SYNC") || !strings.Contains(out, "clerk") || !strings.Contains(out, "dry run: nothing was sent") {
		t.Fatalf("exit %d:\n%s", r.exit, out)
	}
	// the command runs without starting anything: not even the first-token probe ran
	if n := len(r.platform.requests()); n != 0 {
		t.Fatalf("the platform saw %d requests", n)
	}
}

func TestAnUnknownSyncArgumentIsRefusedWithUsage(t *testing.T) {
	r := startRig(t, rigOptions{args: []string{"sync", "--dry-run", "--force"}, define: ordersDefinitions})
	out := r.out.String()
	if r.exit != 2 || !strings.Contains(out, "unknown argument: --force") || !strings.Contains(out, "usage: sync [--dry-run]") || len(r.platform.syncs()) != 0 {
		t.Fatalf("exit %d:\n%s", r.exit, out)
	}
}

func TestAFailedCategoryExitsWithOneAndStillPrintsTheReport(t *testing.T) {
	p := newFakePlatform(t)
	p.respond("event-types", 422, `{"error":"boom"}`)
	r := startRig(t, rigOptions{platform: p, args: []string{"sync"}, define: ordersDefinitions})
	out := r.out.String()
	if r.exit != 1 || !strings.Contains(out, "EVENT_TYPES") || !strings.Contains(out, "FAILED") || !strings.Contains(out, "ROLES") || !strings.Contains(out, "sync failed") {
		t.Fatalf("exit %d:\n%s", r.exit, out)
	}
	if len(p.syncs()) != 8 {
		t.Fatalf("%d sync calls: the other categories were not attempted", len(p.syncs()))
	}
}

func TestTheSyncCommandOfADisabledModuleExitsWithTwo(t *testing.T) {
	r := startRig(t, rigOptions{args: []string{"sync"}, env: map[string]string{"LOGRES_ENABLED": "false"}})
	if r.exit != 2 || !strings.Contains(r.out.String(), "disabled") {
		t.Fatalf("exit %d:\n%s", r.exit, r.out.String())
	}
}

func TestAnyOtherArgumentStartsTheApplicationNormally(t *testing.T) {
	// a command the module does not claim is not run: Launch would start and serve
	r := startRig(t, rigOptions{define: ordersDefinitions})
	if len(r.platform.syncs()) != 0 {
		t.Fatal("a start synced definitions")
	}
}

func TestATransientFailureOfASyncCallIsRetriedBySDKTransport(t *testing.T) {
	p := newFakePlatform(t)
	p.respond("roles", 503, `{"error":"UNAVAILABLE"}`)
	r := startRig(t, rigOptions{platform: p, define: func(d *logres.Declared) {
		d.Definitions("m").Role(logres.NewRole("clerk"))
	}})
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err == nil {
		t.Fatal("a persistent 503 succeeded")
	}
	if n := len(p.syncs()); n != 3 {
		t.Fatalf("%d calls, want the SDK's 3 attempts", n)
	}
}

// The platform has no default target for a scheduled job (a job without one fails every firing), so the
// sync sends this service's own receiver as the target when the base is configured (found against a
// real platform, G7.7).
func TestAJobWithNoTargetIsDeliveredToTheServicesOwnReceiverAndAPathIsResolvedAgainstTheBase(t *testing.T) {
	targets := func(env map[string]string, register bool, jobs ...logres.ScheduledJob) []string {
		t.Helper()
		o := rigOptions{env: env, define: func(d *logres.Declared) {
			defs := d.Definitions("m")
			for _, j := range jobs {
				defs.ScheduledJob(j)
			}
		}}
		if register {
			o.locks = true
			o.register = func(fc *logres.Platform) error {
				for _, j := range jobs {
					if err := fc.Receivers().OnScheduledJob(j.Code, logres.JobOptions{}, okJob); err != nil {
						return err
					}
				}
				return nil
			}
		}
		r := startRig(t, o)
		if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
			t.Fatal(err)
		}
		req, _ := r.platform.syncOf("scheduled-jobs")
		var out []string
		for _, j := range req.json(t)["jobs"].([]any) {
			target, _ := j.(map[string]any)["targetUrl"].(string)
			out = append(out, target)
		}
		return out
	}
	none := logres.NewScheduledJob("none", "None", "0 0 2 * * *")
	path := logres.NewScheduledJob("path", "Path", "0 0 2 * * *").Targeting("/custom/run")
	abs := logres.NewScheduledJob("abs", "Abs", "0 0 2 * * *").Targeting("https://elsewhere.example/jobs")
	base := map[string]string{"LOGRES_SUBSCRIPTION_TARGET_BASE_URL": "http://svc.example:8091/"}

	if got := targets(base, true, none, path, abs); !slices.Equal(got, []string{"http://svc.example:8091/fc/scheduled-jobs", "http://svc.example:8091/custom/run", "https://elsewhere.example/jobs"}) {
		t.Errorf("with a base and a handler: %v", got)
	}
	withPath := map[string]string{"LOGRES_SUBSCRIPTION_TARGET_BASE_URL": "http://svc.example:8091", "LOGRES_RECEIVERS_PATH": "/hooks"}
	if got := targets(withPath, true, none); !slices.Equal(got, []string{"http://svc.example:8091/hooks/scheduled-jobs"}) {
		t.Errorf("with receivers.path: %v", got)
	}
	if got := targets(base, false, none); !slices.Equal(got, []string{""}) {
		t.Errorf("no handler here, so no guess: %v", got)
	}
	if got := targets(nil, true, none, abs); !slices.Equal(got, []string{"", "https://elsewhere.example/jobs"}) {
		t.Errorf("no base: %v", got)
	}
}
