package logres_test

import (
	"context"
	"encoding/json/v2"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
	"seroni.logres.io/go/mail"
)

// Mail (mail contract sections 2 and 9): the message types are synced after the event types, and
// the platform's outcome events are received, typed, on a named dispatch endpoint.

var (
	mailInvoiceIssued = mail.NewType("orders:billing:invoice:issued", "Invoice issued",
		"Sent to the customer when an invoice is issued.", mail.RepeatWindow(time.Hour))
	mailSignInCode = mail.NewType("orders:auth:session:sign-in-code", "Sign-in code", "", mail.RepeatWindow(0))
)

func mailRig(t *testing.T, o rigOptions, types ...mail.Type) (*rig, error) {
	t.Helper()
	var md *mail.Declared
	o.declare = func(app *fw.App) { md = mail.Declare(app, types...) }
	o.buildOpts = func(*fw.Boot) []logres.BuildOption {
		return []logres.BuildOption{logres.WithMail(md)}
	}
	o.define = func(d *logres.Declared) {
		d.Definitions("orders").EventType("orders:billing:invoice:issued", "Invoice issued", "")
	}
	return tryRig(t, o)
}

func TestTheMailTypesAreSyncedAfterTheEventTypes(t *testing.T) {
	r, err := mailRig(t, rigOptions{}, mailInvoiceIssued, mailSignInCode)
	if err != nil {
		t.Fatal(err)
	}
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatal(err)
	}
	if got := r.platform.syncedResources(); !slices.Equal(got, []string{"event-types", "mail-types"}) {
		t.Fatalf("synced %v, want the event types, then the mail types", got)
	}
	var order []logres.Category
	for _, c := range report.Categories {
		order = append(order, c.Category)
	}
	if i := slices.Index(order, logres.CategoryEventTypes); i < 0 || i+1 >= len(order) || order[i+1] != logres.CategoryMailTypes {
		t.Fatalf("categories %v: MAIL_TYPES follows EVENT_TYPES", order)
	}
	req, _ := r.platform.syncOf("mail-types")
	if req.method != "POST" || req.path != "/api/applications/orders/mail-types/sync" || req.query != "" {
		t.Fatalf("request %+v: a full replace that never removes unlisted types", req)
	}
	var body struct {
		MailTypes []map[string]any `json:"mailTypes"`
	}
	if err := json.Unmarshal([]byte(req.body), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.MailTypes) != 2 {
		t.Fatalf("body %s", req.body)
	}
	first, second := body.MailTypes[0], body.MailTypes[1]
	if first["code"] != "orders:billing:invoice:issued" || first["name"] != "Invoice issued" || first["description"] == nil ||
		first["repeatWindowSeconds"] != float64(3600) {
		t.Errorf("first %v", first)
	}
	if second["repeatWindowSeconds"] != float64(0) {
		t.Errorf("second %v: a window of 0 (off) is sent as 0", second)
	}
	if _, has := second["description"]; has {
		t.Errorf("second %v: an empty description is left out", second)
	}
	res, _ := report.Of(logres.CategoryMailTypes)
	if res.Outcome != logres.OutcomeSynced || res.Sent != 2 || res.Created != 2 || !strings.HasPrefix(res.Describe(), "MAIL_TYPES") {
		t.Errorf("result %+v", res)
	}
}

func TestADryRunReportsTheMailTypesAndSendsNothing(t *testing.T) {
	r, err := mailRig(t, rigOptions{}, mailInvoiceIssued)
	if err != nil {
		t.Fatal(err)
	}
	report, err := r.fc.Sync(t.Context(), logres.SyncDryRun)
	if err != nil {
		t.Fatal(err)
	}
	res, _ := report.Of(logres.CategoryMailTypes)
	if res.Outcome != logres.OutcomeWouldSync || len(res.Codes) != 1 || res.Codes[0] != "orders:billing:invoice:issued" {
		t.Fatalf("result %+v", res)
	}
	if n := len(r.platform.syncs()); n != 0 {
		t.Errorf("a dry run made %d sync requests", n)
	}
}

func TestAFailedMailTypeSyncFailsTheSyncAfterTheOthers(t *testing.T) {
	r, err := mailRig(t, rigOptions{}, mailInvoiceIssued)
	if err != nil {
		t.Fatal(err)
	}
	r.platform.respond("mail-types", 404, `{"error":"NOT_FOUND"}`)
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if _, ok := errors.AsType[*logres.SyncError](err); !ok {
		t.Fatalf("error %v", err)
	}
	if res, _ := report.Of(logres.CategoryMailTypes); res.Outcome != logres.OutcomeFailed || !strings.Contains(res.Message, "404") {
		t.Errorf("result %+v", res)
	}
	if res, _ := report.Of(logres.CategoryEventTypes); res.Outcome != logres.OutcomeSynced {
		t.Errorf("event types %+v", res)
	}
}

func TestNoMailTypesSkipsTheCategory(t *testing.T) {
	r, err := mailRig(t, rigOptions{})
	if err != nil {
		t.Fatal(err)
	}
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatal(err)
	}
	if res, _ := report.Of(logres.CategoryMailTypes); res.Outcome != logres.OutcomeSkipped {
		t.Errorf("result %+v", res)
	}
}

func TestAMailTypeOfAnotherApplicationIsAStartUpProblem(t *testing.T) {
	_, err := mailRig(t, rigOptions{}, mail.NewType("billing:invoices:invoice:issued", "Issued", ""))
	mustFail(t, err, "billing:invoices:invoice:issued", "mail type code must start with the application 'orders'")
}

// ---- outcomes ------------------------------------------------------------------------------------

type seenOutcome struct {
	client string
	jobID  string
	o      logres.MailOutcome
}

func outcomeRig(t *testing.T, env map[string]string, endpoint string, got *recorderOf[seenOutcome]) (*rig, error) {
	t.Helper()
	return tryRig(t, rigOptions{env: env, register: func(fc *logres.Platform) error {
		return logres.OnMailOutcomes(fc, endpoint, func(_ context.Context, cx fw.Context, meta logres.DeliveryMeta, o logres.MailOutcome) (logres.DispatchResult, error) {
			got.add(seenOutcome{client: cx.Client().String(), jobID: meta.JobID, o: o})
			return logres.Ack{}, nil
		})
	}})
}

var withTargetBase = map[string]string{"FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL": "https://orders.example.com"}

func deliverOutcome(t *testing.T, r *rig, endpoint, jobID string, o fakeplatform.MailOutcome) reply {
	t.Helper()
	job, err := fakeplatform.MailOutcomeJob(jobID, "acme", o)
	if err != nil {
		t.Fatal(err)
	}
	req, err := fakeplatform.DeliverTo(t.Context(), receivers, endpoint, signing, job)
	if err != nil {
		t.Fatal(err)
	}
	return r.postRequest(req)
}

func TestMailOutcomesArriveTypedOnTheirNamedEndpoint(t *testing.T) {
	var got recorderOf[seenOutcome]
	r, err := outcomeRig(t, withTargetBase, logres.MailOutcomesEndpoint, &got)
	if err != nil {
		t.Fatal(err)
	}
	delivery := logres.MailDelivery{MessageID: "0ABCDEFGHJKM1", Type: "orders:billing:invoice:issued", Reference: "invoice:inv_7", ClientCode: "acme", Recipient: "zoe@example.com"}
	outcomes := []fakeplatform.MailOutcome{
		logres.MailSent{MailDelivery: delivery},
		logres.MailDelivered{MailDelivery: delivery},
		logres.MailBounced{MailDelivery: delivery, Permanent: true},
		logres.MailComplained{MailDelivery: delivery},
		logres.MailDropped{MailDelivery: delivery, Reason: logres.MailDropRecipientLimited},
		logres.MailTypePaused{Type: "orders:billing:invoice:issued", ClientCode: "acme"},
		logres.MailTypeResumed{Type: "orders:billing:invoice:issued"},
	}
	for i, o := range outcomes {
		if res := deliverOutcome(t, r, logres.MailOutcomesEndpoint, "dj_"+string(rune('a'+i)), o); res.status != 200 || res.body != `{"ack":true}` {
			t.Fatalf("%T: %d %s", o, res.status, res.body)
		}
	}
	all := got.get()
	if len(all) != len(outcomes) {
		t.Fatalf("handled %d outcomes, want %d", len(all), len(outcomes))
	}
	for i, s := range all {
		if s.o != outcomes[i] || s.client != "acme" || s.jobID != "dj_"+string(rune('a'+i)) {
			t.Errorf("outcome %d: %+v, want %+v for acme", i, s, outcomes[i])
		}
	}
	if b, ok := all[2].o.(logres.MailBounced); !ok || !b.Permanent || b.Recipient != "zoe@example.com" || b.MessageID != "0ABCDEFGHJKM1" {
		t.Errorf("bounce %+v", all[2].o)
	}
	var sub logres.Subscription
	for _, s := range r.fc.Catalog().Subscriptions() {
		if s.Code == "mail-outcomes" {
			sub = s
		}
	}
	if sub.Target != "/fc/dispatch/mail-outcomes" || !slices.Equal(sub.EventTypes, logres.MailOutcomeEvents()) || len(sub.EventTypes) != 7 {
		t.Fatalf("subscription %+v", sub)
	}
	if _, err := r.fc.Sync(t.Context(), logres.SyncApply); err != nil {
		t.Fatal(err)
	}
	req, ok := r.platform.syncOf("subscriptions")
	if !ok || !strings.Contains(req.body, `"target":"https://orders.example.com/fc/dispatch/mail-outcomes"`) ||
		!strings.Contains(req.body, `"eventTypeCode":"platform:mail:delivery:bounced"`) {
		t.Fatalf("subscription sync %+v", req)
	}
}

func TestAnOutcomeThatDoesNotDecodeIsRejectedAndAnUnknownOneAcknowledged(t *testing.T) {
	var got recorderOf[seenOutcome]
	r, err := outcomeRig(t, withTargetBase, "notices.mail", &got)
	if err != nil {
		t.Fatal(err)
	}
	bad := fakeplatform.Job{ID: "dj_bad", Code: logres.MailBouncedEvent, Client: "acme", Data: `{"messageId":"m1","permanent":"yes"}`}
	req, err := fakeplatform.DeliverTo(t.Context(), receivers, "notices.mail", signing, bad)
	if err != nil {
		t.Fatal(err)
	}
	if res := r.postRequest(req); res.status != 422 {
		t.Errorf("undecodable data: %d %s, want 422", res.status, res.body)
	}
	unknown := fakeplatform.Job{ID: "dj_new", Code: "platform:mail:delivery:opened", Client: "acme", Data: `{"messageId":"m1"}`}
	req, err = fakeplatform.DeliverTo(t.Context(), receivers, "notices.mail", signing, unknown)
	if err != nil {
		t.Fatal(err)
	}
	if res := r.postRequest(req); res.status != 200 || res.body != `{"ack":true}` {
		t.Errorf("an unknown outcome: %d %s, want an ack", res.status, res.body)
	}
	if n := len(got.get()); n != 0 {
		t.Errorf("the handler ran %d times", n)
	}
	if !r.logs.has("WARN flowcatalyst: a mail outcome of a type this version does not know was acknowledged") {
		t.Error("an unknown outcome is not logged")
	}
	codes := []string{}
	for _, s := range r.fc.Catalog().Subscriptions() {
		codes = append(codes, s.Code)
	}
	if !slices.Contains(codes, "mail-outcomes-notices-mail") {
		t.Errorf("subscriptions %v: the endpoint's dot becomes a dash", codes)
	}
}

func TestMailOutcomesNeedTheTargetBaseOnlyWhileEnabled(t *testing.T) {
	var got recorderOf[seenOutcome]
	_, err := outcomeRig(t, nil, logres.MailOutcomesEndpoint, &got)
	mustFail(t, err, "flowcatalyst.subscription-target-base-url", "mail outcomes")

	r, err := outcomeRig(t, map[string]string{"FLOWCATALYST_ENABLED": "false"}, logres.MailOutcomesEndpoint, &got)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(r.fc.Catalog().Subscriptions()); n != 0 {
		t.Errorf("a disabled module declared %d subscriptions", n)
	}
}

func TestReceivingMailOutcomesTwiceOnOneEndpointIsRefused(t *testing.T) {
	_, err := tryRig(t, rigOptions{env: withTargetBase, register: func(fc *logres.Platform) error {
		h := func(context.Context, fw.Context, logres.DeliveryMeta, logres.MailOutcome) (logres.DispatchResult, error) {
			return logres.Ack{}, nil
		}
		if err := logres.OnMailOutcomes(fc, "mail-outcomes", h); err != nil {
			return err
		}
		return logres.OnMailOutcomes(fc, "mail-outcomes", h)
	}})
	if err == nil || !strings.Contains(err.Error(), "already declared") {
		t.Fatalf("error %v", err)
	}
}
