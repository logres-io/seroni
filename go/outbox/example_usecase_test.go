package outbox_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/outbox"
	"seroni.logres.io/go/usecase"
)

// Reminder is the aggregate the use case creates.
type Reminder struct{ ID, InvoiceID string }

// AuditEntity names the aggregate for the audit row.
func (r Reminder) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Reminder", ID: r.ID} }

// ReminderScheduled is the event the use case emits.
type ReminderScheduled struct {
	Meta      event.Metadata `json:"-"`
	InvoiceID string         `json:"invoiceId"`
}

// Metadata returns the event's metadata.
func (e ReminderScheduled) Metadata() event.Metadata { return e.Meta }

// ScheduleReminder is the command.
type ScheduleReminder struct {
	usecase.NoAuditData
	InvoiceID string
	At        time.Time
}

// reminderTable stands in for the application's repository; the use case only inserts.
type reminderTable struct{}

func (reminderTable) Insert(context.Context, *database.Tx, fw.ClientID, Reminder) error { return nil }

// ScheduleReminderUseCase records a reminder and schedules the job that sends it.
type ScheduleReminderUseCase struct {
	usecase.NoValidation[ScheduleReminder]
	Reminders usecase.Inserter[Reminder]
	// Target is Worker.DispatchTarget("invoice-reminders"), asked once where the worker is built and
	// passed in as a value: the use case does not depend on the worker.
	Target string
}

// Authorize requires the permission to manage invoices.
func (ScheduleReminderUseCase) Authorize(_ context.Context, cx fw.Context, _ ScheduleReminder) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("billing:invoice:manage"))
}

// Execute plans the reminder and, with Plan.Dispatch, a job scheduled for later. The job is written
// to the outbox in the plan's transaction, and the worker delivers it to the endpoint's handler
// (Worker.OnDispatch) when it is due.
func (u ScheduleReminderUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[ScheduleReminder], _ *database.DB) (*usecase.Plan[ReminderScheduled], error) {
	c := cmd.Command()
	job, err := usecase.NewDispatchJob("acme:billing:invoice-reminder", u.Target,
		usecase.ScheduledFor(c.At), usecase.JSONPayload(map[string]string{"invoiceId": c.InvoiceID}),
		usecase.IdempotencyKey("reminder-"+c.InvoiceID))
	if err != nil {
		return nil, err
	}
	ev := ReminderScheduled{
		Meta: event.New(cx, event.Fields{
			EventID: "evt_1", Type: event.MustType("acme:billing:reminder:scheduled"), SubjectID: c.InvoiceID,
			Time: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
		}),
		InvoiceID: c.InvoiceID,
	}
	return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, Reminder{ID: "rem_" + c.InvoiceID, InvoiceID: c.InvoiceID}), u.Reminders)).
		Dispatch(job), nil
}

// The outbox worker is called from a use case through the target it hands out: a job built with that
// target and added with Plan.Dispatch reaches the endpoint registered with Worker.OnDispatch. A plan
// is a value, so this example plans the use case and needs no database.
func ExampleWorker_DispatchTarget_usecase() {
	var w outbox.Worker // the target is computed from the name alone; a built Worker gives the same
	uc := ScheduleReminderUseCase{Reminders: reminderTable{}, Target: w.DispatchTarget("invoice-reminders")}

	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("billing:invoice:manage"))
	plan, err := usecase.PlanAuthorizedOf(context.Background(), cx, nil, uc,
		ScheduleReminder{InvoiceID: "inv_1", At: time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)})
	if err != nil {
		fmt.Println(err)
		return
	}
	ev, ok := plan.Event()
	fmt.Println(ev.InvoiceID, ok, uc.Target)
	// Output: inv_1 true http://standalone.invalid/dispatch/invoice-reminders
}
