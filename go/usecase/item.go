package usecase

import (
	"context"
	"errors"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// OutboxItemType is the type of an outbox row that a framework module writes as a plan step: a
// row the platform's outbox processor delivers to a batch endpoint of its own. The set is closed.
type OutboxItemType string

// The item types a plan step may write.
const (
	// OutboxUsage is a usage record (metering contract section 4), delivered to
	// POST /api/usage/batch. The metering module's Record makes it.
	OutboxUsage OutboxItemType = "USAGE"
	// OutboxMail is an outbound mail (mail contract section 5), delivered to POST /api/mail/batch.
	// The mail module's Mails.Mail and Mails.Send make it.
	OutboxMail OutboxItemType = "MAIL"
)

// maxItemID is the longest outbox row id (outbox_messages.id is VARCHAR(26)).
const maxItemID = 26

// OutboxItem is one row of outbox_messages written by a plan step: its type, its id and its
// payload, the batch item exactly as the platform's endpoint reads it. The row has no message
// group; its client_id is the Context's client.
type OutboxItem struct {
	Type    OutboxItemType
	ID      string
	Payload string
}

// itemStep is an [OutboxItem] as a plan step.
type itemStep struct {
	item    OutboxItem
	written func()
}

// ItemStep returns the plan step that writes item to the outbox in the attempt's transaction, in
// plan order beside the other steps (write-path contract section 7, amendment 2026-12-04). It is
// neither an aggregate step nor an append: it is never the audit row's subject, and a plan of
// items and events with no aggregate step is allowed. written, when not nil, is called once the
// row is written in the attempt's transaction (before the commit).
//
// It is the seam of the framework's modules that write an outbox row of their own type, such as
// metering's Record: an application calls the module, never this. An item of a type outside
// [OutboxItemType]'s set, without an id, with an id longer than 26 characters or without a payload
// fails the run as INTERNAL / INVALID_OUTBOX_ITEM, logged as a bug; a failure to write it is
// INTERNAL / OUTBOX.
func ItemStep(item OutboxItem, written func()) Step { return itemStep{item: item, written: written} }

func (itemStep) step()                                  {}
func (itemStep) aggregate() (fw.ClientID, Entity, bool) { return fw.ClientID{}, Entity{}, false }

// apply is never called: the runner writes an item with the Context's client (writeItem).
func (itemStep) apply(context.Context, *database.Tx) (bool, error) {
	return false, errors.New("usecase: an outbox item step is written by the runner")
}

// check is step 3 for an item: a known type, an id that fits the column, a payload.
func (s itemStep) check() error { return s.item.check() }

func (item OutboxItem) check() error {
	switch item.Type {
	case OutboxUsage, OutboxMail:
	default:
		return fmt.Errorf("an outbox item of the unknown type '%s'", item.Type)
	}
	if item.ID == "" || len(item.ID) > maxItemID {
		return fmt.Errorf("an outbox item id is 1 to %d characters, not %d", maxItemID, len(item.ID))
	}
	if item.Payload == "" {
		return errors.New("an outbox item without a payload")
	}
	return nil
}

func (r *Runner) writeItem(ctx context.Context, tx *database.Tx, cx fw.Context, s itemStep) error {
	if err := r.outbox.insert(ctx, tx, []outboxRow{{id: s.item.ID, typ: string(s.item.Type), payload: s.item.Payload, client: cx.Client().String()}}); err != nil {
		return err
	}
	if s.written != nil {
		s.written()
	}
	return nil
}

// WriteItem writes item to the outbox in tx, a transaction the caller owns, for cx's client: the
// row [ItemStep] writes in a run (no message group, the trace context in headers), for a framework
// module that writes its row outside a use case, such as the mail module's Send. An item that
// [ItemStep] would refuse is an error here, and nothing is written.
func (w *OutboxWriter) WriteItem(ctx context.Context, tx *database.Tx, cx fw.Context, item OutboxItem) error {
	if cx.IsZero() {
		return fw.ErrZeroContext
	}
	if tx == nil {
		return errors.New("usecase: WriteItem needs a transaction")
	}
	if err := item.check(); err != nil {
		return fmt.Errorf("usecase: %w", err)
	}
	return w.insert(ctx, tx, []outboxRow{{id: item.ID, typ: string(item.Type), payload: item.Payload, client: cx.Client().String()}})
}
