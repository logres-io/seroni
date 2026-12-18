package logres_test

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
	"seroni.logres.io/go/usecase"
)

// Declared job types (write-path contract section 7b, flowcatalyst contract section 4; owner ruling
// 2026-12-18).

type exportRequest struct {
	InvoiceID string `json:"invoiceId"`
	Copies    int    `json:"copies"`
}

type reminder struct {
	OrderID string `json:"orderId"`
}

var (
	exportJob   = usecase.MustJobType[exportRequest]("orders:billing:export")
	reminderJob = usecase.MustJobType[reminder]("orders:sales:payment-reminder")
	// a job type of another application, received here
	syncJob = usecase.MustJobType[reminder]("billing:invoices:sync")
)

// deliverJob delivers the job a job type makes, as the platform would: the outbox row's payload
// read back by the fake platform, signed and posted to the endpoint.
func deliverJob(t *testing.T, r *rig, endpoint string, job usecase.DispatchJob) reply {
	t.Helper()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	j, err := fakeplatform.JobFromOutbox(usecase.DispatchJobPayload(cx, "dj_0HZXEQ5Y8JY61", job))
	if err != nil {
		t.Fatal(err)
	}
	req, err := fakeplatform.DeliverTo(t.Context(), receivers, endpoint, signing, j)
	if err != nil {
		t.Fatal(err)
	}
	return r.postRequest(req)
}

func TestOnJobDeliversTheTypedPayloadTheSenderWrote(t *testing.T) {
	exports, reminders := &recorderOf[exportRequest]{}, &recorderOf[reminder]{}
	r := startRig(t, rigOptions{register: func(fc *logres.Platform) error {
		if err := logres.OnJob(fc.Receivers(), exportJob, func(_ context.Context, _ fw.Context, d logres.Delivery[exportRequest]) (logres.DispatchResult, error) {
			exports.add(d.Data)
			return logres.Ack{}, nil
		}); err != nil {
			return err
		}
		return logres.OnJobNamed(fc.Receivers(), "reminders", reminderJob, func(_ context.Context, _ fw.Context, d logres.Delivery[reminder]) (logres.DispatchResult, error) {
			reminders.add(d.Data)
			return logres.Ack{}, nil
		})
	}})
	export, err := exportJob.Job("https://orders.test/fc/dispatch", exportRequest{InvoiceID: "inv_9", Copies: 2}, usecase.MessageGroup("invoice:inv_9"))
	if err != nil {
		t.Fatal(err)
	}
	if got := deliverJob(t, r, "", export); got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("export: %d %s", got.status, got.body)
	}
	remind, err := reminderJob.Job("https://orders.test/fc/dispatch/reminders", reminder{OrderID: "ord_20"})
	if err != nil {
		t.Fatal(err)
	}
	if got := deliverJob(t, r, "reminders", remind); got.status != 200 {
		t.Fatalf("reminder: %d %s", got.status, got.body)
	}
	if got := exports.get(); len(got) != 1 || got[0] != (exportRequest{InvoiceID: "inv_9", Copies: 2}) {
		t.Fatalf("exports %+v", got)
	}
	if got := reminders.get(); len(got) != 1 || got[0].OrderID != "ord_20" {
		t.Fatalf("reminders %+v", got)
	}
	// exactly the code: not a family, not a longer code, not another endpoint
	for _, c := range []struct{ endpoint, code string }{
		{"", "orders:billing:export:again"}, {"", "orders:billing"}, {"reminders", exportJob.Code()},
	} {
		body := `{"invoiceId":"inv_9"}`
		path := "/fc/dispatch"
		if c.endpoint != "" {
			path += "/" + c.endpoint
		}
		if got := r.post(path, body, dispatchHeaders(body, c.code, nil)); got.status != 422 || !strings.Contains(got.body, "no handler") {
			t.Errorf("%s on %q: %d %s", c.code, c.endpoint, got.status, got.body)
		}
	}
}

// A payload of another shape is answered as OnDispatch answers a decode failure: the same status,
// outcome header and body.
func TestAJobOfAnotherShapeGetsTheAnswerOfOnDispatch(t *testing.T) {
	ran := &recorderOf[string]{}
	handler := func(_ context.Context, _ fw.Context, _ logres.Delivery[exportRequest]) (logres.DispatchResult, error) {
		ran.add("ran")
		return logres.Ack{}, nil
	}
	typed := startRig(t, rigOptions{register: func(fc *logres.Platform) error {
		return logres.OnJob(fc.Receivers(), exportJob, handler)
	}})
	plain := startRig(t, rigOptions{register: func(fc *logres.Platform) error {
		return logres.OnDispatch(fc.Receivers(), exportJob.Code(), handler)
	}})
	body := `{"id":"dj_0HZXEQ5Y8JY5Z","type":"orders:billing:export","attemptNumber":1,"data":{"invoiceId":7,"copies":"two"}}`
	a := typed.post("/fc/dispatch", body, dispatchHeaders(body, exportJob.Code(), nil))
	b := plain.post("/fc/dispatch", body, dispatchHeaders(body, exportJob.Code(), nil))
	if a.status != 422 || a.header.Get("FlowCatalyst-Outcome") != "reject" || !strings.Contains(a.body, "does not decode into logres_test.exportRequest") {
		t.Fatalf("OnJob: %d %s", a.status, a.body)
	}
	if a.status != b.status || a.body != b.body || a.header.Get("FlowCatalyst-Outcome") != b.header.Get("FlowCatalyst-Outcome") {
		t.Fatalf("OnJob %d %s, OnDispatch %d %s", a.status, a.body, b.status, b.body)
	}
	if got := ran.get(); len(got) != 0 {
		t.Fatal("a handler ran")
	}
}

func TestADuplicateJobTypeCodeIsRefusedAtStartUp(t *testing.T) {
	other := usecase.MustJobType[reminder](exportJob.Code()) // the code of exportJob, another payload
	t.Run("declared twice", func(t *testing.T) {
		_, err := tryRig(t, rigOptions{define: func(d *logres.Declared) {
			d.Definitions("billing").JobTypes(exportJob)
			d.Definitions("exports").JobTypes(exportJob)
		}})
		mustFail(t, err, "duplicate job type, already declared by module 'billing'")
	})
	t.Run("declared and received with another payload", func(t *testing.T) {
		_, err := tryRig(t, rigOptions{
			define: func(d *logres.Declared) { d.Definitions("billing").JobTypes(exportJob) },
			register: func(fc *logres.Platform) error {
				return logres.OnJob(fc.Receivers(), other, func(context.Context, fw.Context, logres.Delivery[reminder]) (logres.DispatchResult, error) {
					return logres.Ack{}, nil
				})
			},
		})
		mustFail(t, err, "job type 'orders:billing:export' is declared by module 'billing' with payload logres_test.exportRequest and cannot be received with payload logres_test.reminder")
	})
	t.Run("received on two endpoints with two payloads", func(t *testing.T) {
		_, err := tryRig(t, rigOptions{register: func(fc *logres.Platform) error {
			if err := logres.OnJob(fc.Receivers(), exportJob, func(context.Context, fw.Context, logres.Delivery[exportRequest]) (logres.DispatchResult, error) {
				return logres.Ack{}, nil
			}); err != nil {
				return err
			}
			return logres.OnJobNamed(fc.Receivers(), "exports", other, func(context.Context, fw.Context, logres.Delivery[reminder]) (logres.DispatchResult, error) {
				return logres.Ack{}, nil
			})
		}})
		mustFail(t, err, "is received on the default endpoint with payload logres_test.exportRequest")
	})
	t.Run("received twice on one endpoint", func(t *testing.T) {
		_, err := tryRig(t, rigOptions{register: func(fc *logres.Platform) error {
			h := func(context.Context, fw.Context, logres.Delivery[exportRequest]) (logres.DispatchResult, error) {
				return logres.Ack{}, nil
			}
			if err := logres.OnJob(fc.Receivers(), exportJob, h); err != nil {
				return err
			}
			return logres.OnJob(fc.Receivers(), exportJob, h)
		}})
		mustFail(t, err, "a dispatch handler for 'orders:billing:export' is already registered")
	})
}

func TestADeclaredJobTypeMustBeTheApplicationsAndNotZero(t *testing.T) {
	var zero usecase.JobType[exportRequest]
	_, err := tryRig(t, rigOptions{define: func(d *logres.Declared) {
		d.Definitions("billing").JobTypes(syncJob, zero)
	}})
	mustFail(t, err,
		"job type code must start with the application 'orders': the platform creates a job only under the code of the application that sends it",
		"the zero JobType")
	r := startRig(t, rigOptions{register: func(fc *logres.Platform) error {
		err := logres.OnJob(fc.Receivers(), zero, func(context.Context, fw.Context, logres.Delivery[exportRequest]) (logres.DispatchResult, error) {
			return logres.Ack{}, nil
		})
		if !errors.Is(err, usecase.ErrZeroJobType) {
			t.Errorf("OnJob of the zero JobType: %v", err)
		}
		return nil
	}})
	if got := r.fc.JobTypes(); len(got) != 0 {
		t.Fatalf("listed %+v", got)
	}
}

// The list holds what the application gave the module: the job types its definitions declare (sent)
// and those its receivers take, one entry per code.
func TestTheJobTypesAreListed(t *testing.T) {
	r := startRig(t, rigOptions{
		define: func(d *logres.Declared) {
			d.Definitions("billing").JobTypes(exportJob)
			d.Definitions("sales").JobTypes(reminderJob)
		},
		register: func(fc *logres.Platform) error {
			rcv := fc.Receivers()
			if err := logres.OnJobNamed(rcv, "reminders", reminderJob, func(context.Context, fw.Context, logres.Delivery[reminder]) (logres.DispatchResult, error) {
				return logres.Ack{}, nil
			}); err != nil {
				return err
			}
			ackSync := func(context.Context, fw.Context, logres.Delivery[reminder]) (logres.DispatchResult, error) {
				return logres.Ack{}, nil
			}
			if err := logres.OnJobNamed(rcv, "sync", syncJob, ackSync); err != nil {
				return err
			}
			return logres.OnJob(rcv, syncJob, ackSync)
		},
	})
	want := []logres.JobTypeEntry{
		{Code: "billing:invoices:sync", PayloadType: "logres_test.reminder", Endpoints: []string{"", "sync"}},
		{Code: "orders:billing:export", PayloadType: "logres_test.exportRequest", Module: "billing"},
		{Code: "orders:sales:payment-reminder", PayloadType: "logres_test.reminder", Module: "sales", Endpoints: []string{"reminders"}},
	}
	if got := r.fc.JobTypes(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got  %+v\nwant %+v", got, want)
	}
}
