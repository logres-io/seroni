package metering

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"strconv"
	"time"
	"unicode/utf8"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/javafmt"
	"seroni.logres.io/go/usecase"
)

// The bounds of a record (contract section 3).
const (
	// MinQuantity and MaxQuantity bound a record's quantity: a whole number of the meter's unit, so
	// that one bug cannot write a statement no one can correct.
	MinQuantity int64 = 1
	MaxQuantity int64 = 1_000_000_000_000
	// MaxReferenceLength is the longest reference, in characters.
	MaxReferenceLength = 200
	// maxCorrelationLength is the longest correlation id the platform takes.
	maxCorrelationLength = 100
)

// RecordOption adds an optional fact to a record.
type RecordOption func(*recordOptions)

type recordOptions struct{ reference string }

// Reference names the thing the usage is for (an order's id, a file's id), at most 200 characters.
// Never a person's name, address or e-mail: the ledger is kept as written and is not covered by an
// application's erasure.
func Reference(ref string) RecordOption { return func(o *recordOptions) { o.reference = ref } }

// Record returns the plan step that records quantity on meter for the Context's client (contract
// section 3): one USAGE row of the outbox, written in the use case's transaction, so the usage is
// counted exactly when the change that caused it commits, and once (the row's id is the entry's
// id on the platform). Call it in a use case's Execute and put the step in the plan:
//
//	rec, err := meters.Record(cx, ShipmentsDispatched, 1, metering.Reference(shipment.ID))
//	if err != nil {
//		return nil, err
//	}
//	return usecase.NewPlan(dispatched, usecase.Update(loaded, repo), rec), nil
//
// The record's instant is the application clock's now, its client and correlation id the
// Context's. Recording never fails because of a quota: check before the work ([Meters.Check]).
// A use case that changes nothing records nothing (usecase.NoChange).
//
// It fails, a bug in the application, for the zero Context, the platform's own context
// (fw.PlatformClient: usage always names a client), a meter not given to [Declare], a quantity
// outside 1 to 1,000,000,000,000, a reference over 200 characters and a correlation id over 100.
func (m *Meters) Record(cx fw.Context, meter Meter, quantity int64, opts ...RecordOption) (usecase.Step, error) {
	if m == nil {
		return nil, errors.New("metering: Record on a nil *Meters (metering.Build)")
	}
	spec, err := m.declared(cx, meter)
	if err != nil {
		return nil, err
	}
	if quantity < MinQuantity || quantity > MaxQuantity {
		return nil, fmt.Errorf("metering: a quantity on '%s' is a whole number from %d to %d, not %d", spec.code, MinQuantity, MaxQuantity, quantity)
	}
	var o recordOptions
	for _, f := range opts {
		f(&o)
	}
	if utf8.RuneCountInString(o.reference) > MaxReferenceLength {
		return nil, fmt.Errorf("metering: a reference is at most %d characters", MaxReferenceLength)
	}
	if n := len(cx.Correlation().String()); n > maxCorrelationLength {
		return nil, fmt.Errorf("metering: the Context's correlation id is %d characters; the platform takes at most %d", n, maxCorrelationLength)
	}
	id := m.ids.Generate()
	payload := usagePayload(id, spec.code, quantity, m.clock.Now(), cx.Client().String(), cx.Correlation().String(), o.reference)
	counter := m.recorded.With(spec.code)
	// The row is written in the attempt's transaction; fw_usage_recorded_total counts it once the
	// run has committed, so an attempt that rolls back (a conflict retried, a failure) counts nothing.
	return usecase.Steps(
		usecase.ItemStep(usecase.OutboxItem{Type: usecase.OutboxUsage, ID: id, Payload: payload}, nil),
		usecase.AfterCommit(func(context.Context) { counter.Inc() }),
	), nil
}

// declared returns the declared meter, or why it cannot be used for cx.
func (m *Meters) declared(cx fw.Context, meter Meter) (*meterSpec, error) {
	if cx.IsZero() {
		return nil, fw.ErrZeroContext
	}
	if cx.Client() == fw.PlatformClient {
		return nil, errors.New("metering: usage is always for a client, and the platform's own context (fw.PlatformClient) names none")
	}
	if meter.spec == nil {
		return nil, errors.New("metering: the zero Meter: declare a meter with metering.NewMeter and give it to metering.Declare")
	}
	spec, ok := m.meters[meter.spec.code]
	if !ok || spec != meter.spec {
		return nil, fmt.Errorf("metering: the meter '%s' was not given to metering.Declare", meter.spec.code)
	}
	return spec, nil
}

// usagePayload is the USAGE row's payload and the item of POST /api/usage/batch (contract section
// 4): id, meter, quantity, occurredAt (as Java's Instant.toString), clientCode, correlationId and,
// when set, reference, in that order.
func usagePayload(id, meter string, quantity int64, occurredAt time.Time, clientCode, correlationID, reference string) string {
	b := make([]byte, 0, 192)
	b = append(b, '{')
	b = appendString(b, "id", id)
	b = append(b, ',')
	b = appendString(b, "meter", meter)
	b = append(b, `,"quantity":`...)
	b = strconv.AppendInt(b, quantity, 10)
	b = append(b, ',')
	b = appendString(b, "occurredAt", javafmt.Instant(occurredAt))
	b = append(b, ',')
	b = appendString(b, "clientCode", clientCode)
	b = append(b, ',')
	b = appendString(b, "correlationId", correlationID)
	if reference != "" {
		b = append(b, ',')
		b = appendString(b, "reference", reference)
	}
	return string(javafmt.UpperHexEscapes(append(b, '}')))
}

func appendString(b []byte, key, value string) []byte {
	b, _ = jsontext.AppendQuote(b, key)
	b = append(b, ':')
	b, _ = jsontext.AppendQuote(b, value)
	return b
}
