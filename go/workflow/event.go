package workflow

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/push"
)

// PushType is the type of push emitted when a workflow run advances or ends.
const PushType = "workflow.changed"

// JobCodePattern returns the dispatch-job code pattern for an application: {application}:workflow:*.
func JobCodePattern(application string) string { return application + ":workflow:*" }

// EndedType returns the domain event type written when a run reaches a terminal state:
// {application}:workflow:run:ended.
func EndedType(application string) string { return application + ":workflow:run:ended" }

// ProcessCode returns the platform Process catalog code for a workflow kind:
// {application}:workflow:{kind}.
func ProcessCode(application, kind string) string { return application + ":workflow:" + kind }

// TopicPattern returns the push topic pattern for workflow run updates:
// {application}:workflow:{run}.
func TopicPattern(application string) string { return application + ":workflow:{run}" }

// Ended is the domain event emitted once in the transaction that moves a workflow run into a
// terminal state (COMPLETED, FAILED, CANCELLED). It never carries input, data, output, or
// customer error messages.
type Ended struct {
	Meta         event.Metadata `json:"-"`
	ID           string         `json:"id"`
	Workflow     string         `json:"workflow"`
	Version      int            `json:"version"`
	State        RunState       `json:"state"`
	CurrentState string         `json:"currentState"`
	ErrorCode    string         `json:"errorCode,omitzero"`
	StartedBy    string         `json:"startedBy,omitzero"`
	CreatedAt    time.Time      `json:"createdAt"`
	StartedAt    time.Time      `json:"startedAt,omitzero"`
	FinishedAt   time.Time      `json:"finishedAt"`
}

// Metadata implements event.Event.
func (e Ended) Metadata() event.Metadata { return e.Meta }

func (w *Workflows) emitEnded(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *runRecord, code string, now time.Time) error {
	if c, err := fw.ParseCorrelationID(rec.correlation); err == nil {
		cx = cx.WithCorrelation(c)
	}
	typ, err := event.ParseType(EndedType(w.applicationCode()))
	if err != nil {
		return err
	}
	ev := Ended{
		Meta:         event.New(cx, event.Fields{EventID: w.ids.Generate(), Type: typ, SubjectID: rec.id, Time: now}),
		ID:           rec.id,
		Workflow:     rec.workflow,
		Version:      rec.version,
		State:        rec.state,
		CurrentState: string(rec.currentState),
		ErrorCode:    code,
		StartedBy:    rec.startedBy,
		CreatedAt:    rec.createdAt,
		StartedAt:    timeOf(rec.startedAt),
		FinishedAt:   now,
	}
	return w.outbox.WriteEvents(ctx, dbtx.New(tx), cx, []event.Event{ev})
}

func (w *Workflows) topic(runID string) string {
	if w.pushes == nil {
		return ""
	}
	t := w.pushes.Application() + ":workflow:" + runID
	if push.CheckTopic(t) != nil {
		return ""
	}
	return t
}

type pushData struct {
	ID           string   `json:"id"`
	Workflow     string   `json:"workflow"`
	State        RunState `json:"state"`
	CurrentState string   `json:"currentState"`
	Stage        string   `json:"stage,omitzero"`
	Transitions  int      `json:"transitions"`
}

func (w *Workflows) pushChanged(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *runRecord, now time.Time, always bool) error {
	topic := w.topic(rec.id)
	if topic == "" {
		return nil
	}
	if !always && rec.pushedAt != nil && now.Sub(*rec.pushedAt) < w.pushEvery {
		return nil
	}
	p, err := push.New(topic, PushType, pushData{
		ID:           rec.id,
		Workflow:     rec.workflow,
		State:        rec.state,
		CurrentState: string(rec.currentState),
		Stage:        rec.stage,
		Transitions:  rec.transitions,
	})
	if err != nil {
		return err
	}
	if err := w.pushes.Publish(ctx, dbtx.New(tx), cx, p); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, markPushedSQL, rec.id, rec.client.String(), now)
	return err
}
