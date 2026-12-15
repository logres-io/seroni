package sampleitem

import (
	"context"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/usecase"
)

// ReviewEndpoint is the named dispatch endpoint the review timer is delivered to:
// POST {flowcatalyst.receivers.path}/dispatch/sample-items-review. It is this aggregate's own, so a
// failure or a slow delivery here never holds up another consumer.
const ReviewEndpoint = "sample-items-review"

// reviewData is the review timer's payload.
type reviewData struct {
	ID string `json:"id"`
}

// Reviewer is the receiver of the review timer. A delivery can arrive more than once, and a timer
// cannot be taken back, so the handler decides from the state it finds: the Flag use case returns
// no change for a sample item closed or flagged since, and Once skips a delivery of a job it has
// done already.
type Reviewer struct {
	DB       *database.DB
	UseCases *UseCases
}

// Register registers the handler on the review endpoint. Call it in the build function, before
// Platform.Routes closes the registry.
func (r *Reviewer) Register(fc *logres.Platform) error {
	return logres.OnDispatchNamed(fc.Receivers(), ReviewEndpoint, ReviewJob, r.Handle)
}

// Handle flags the sample item. It answers Ack when the work is done or there is nothing left to
// do, Reject for a delivery that can never be processed, and an error for a failure that may pass,
// which the platform retries.
func (r *Reviewer) Handle(ctx context.Context, cx fw.Context, d logres.Delivery[reviewData]) (logres.DispatchResult, error) {
	if !d.HasData {
		return logres.Reject{Reason: "the delivery names no sample item"}, nil
	}
	if _, ok := ParseID(d.Data.ID); !ok {
		return logres.Reject{Reason: "the delivery's sample item id is malformed"}, nil
	}
	_, err := logres.Once(ctx, d.Meta, r.DB, "flag-sample-item", func(ctx context.Context, tx *database.Tx) (bool, error) {
		done, err := r.UseCases.Flag.RunJoined(ctx, cx, FlagCmd{ID: d.Data.ID}, tx)
		return done.Changed(), err
	})
	if ue, ok := usecase.AsError(err); ok && ue.Code() == NotFound.String() {
		return logres.Reject{Reason: "the sample item does not exist"}, nil
	}
	if err != nil {
		return nil, err
	}
	return logres.Ack{}, nil
}
