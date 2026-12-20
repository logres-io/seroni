package longrun

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/push"
)

// PushType is the type of the push written when a run changes. Its data is
// {"id","kind","state","done","total","steps"}: a hint to read the run again, never the run.
const PushType = "long-run.changed"

// noPrincipal stands in the topic for the principal of a run that none started. No subscriber's
// principal is "_", so the starter's rule never matches such a topic.
const noPrincipal = "_"

// OwnTopicPattern is the push topic pattern of the runs a subscriber started itself:
// {application}:long-run:{principal}:{run}. Declare it with the push module to let every signed-in
// principal follow its own runs and nobody else's:
//
//	pushDeclared.Topic(longrun.OwnTopicPattern("orders"))
func OwnTopicPattern(application string) string {
	return application + ":long-run:{principal}:{run}"
}

// AnyTopicPattern is the push topic pattern of every run of the subscriber's client:
// {application}:long-run:{owner}:{run}. Declare it with a required permission, the one given to
// [ReadAll]:
//
//	pushDeclared.Topic(longrun.AnyTopicPattern("orders"), push.Requires("orders:admin:long-runs:read"))
func AnyTopicPattern(application string) string {
	return application + ":long-run:{owner}:{run}"
}

// topic is the topic of a run's pushes, "" when pushes are not written for it: the module has no
// push module, or the principal's id cannot be a topic segment.
func (r *Runs) topic(principal, run string) string {
	if r.pushes == nil {
		return ""
	}
	if principal == "" {
		principal = noPrincipal
	}
	t := r.pushes.Application() + ":long-run:" + principal + ":" + run
	if push.CheckTopic(t) != nil {
		return ""
	}
	return t
}

// pushData is what a push carries: counts and a state, never a value of the application's.
type pushData struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	State State  `json:"state"`
	Done  int64  `json:"done"`
	Total int64  `json:"total"`
	Steps int    `json:"steps"`
}

// push writes the run's push in tx. always is a change of state; progress alone is pushed at most
// once per longrun.progress-interval.
func (r *Runs) push(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *record, now time.Time, always bool) error {
	topic := r.topic(rec.principal, rec.id)
	if topic == "" {
		return nil
	}
	if !always && rec.pushedAt != nil && now.Sub(*rec.pushedAt) < r.pushEvery {
		return nil
	}
	p, err := push.New(topic, PushType, pushData{
		ID: rec.id, Kind: rec.kind, State: rec.state, Done: rec.done, Total: rec.total, Steps: rec.steps,
	})
	if err != nil {
		return err
	}
	if err := r.pushes.Publish(ctx, dbtx.New(tx), cx, p); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, markPushed, rec.id, rec.client, now)
	return err
}
