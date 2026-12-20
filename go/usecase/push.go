package usecase

import (
	"context"
	"errors"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/pushrow"
)

// stepPush is the step code of a push that cannot be written (push contract section 2).
const stepPush = "PUSH"

// pushStep is a push to clients: a PUSH row of the application's outbox (outbox_messages) written by
// the runner, with the Context's client. The platform's push gateway delivers it (push contract
// section 18).
type pushStep struct {
	topic, typ, data string
	id, clientCode   string
	group            string // the outbox message group, "" for the topic
	ungrouped        bool
	err              error // the push was refused when it was built
}

// PushOption changes how a push is written: its message group ([PushMessageGroup],
// [PushUngrouped]), its id ([PushID]) and the client it names ([PushClientCode]).
type PushOption func(*pushStep)

// PushID sets the push id, which is the outbox row id and the payload's pushId (1 to 26 characters
// [0-9A-Za-z_-]); without it a TSID is generated.
func PushID(id string) PushOption { return func(p *pushStep) { p.id = id } }

// PushClientCode names the client the push is for by identifier, instead of the Context's client
// (the row's client_id stays the Context's).
func PushClientCode(code string) PushOption { return func(p *pushStep) { p.clientCode = code } }

// PushMessageGroup sets the outbox message group of the push's row; the default is the topic, so
// the pushes of one topic reach the gateway in order.
func PushMessageGroup(group string) PushOption { return func(p *pushStep) { p.group = group } }

// PushUngrouped writes the row with no message group: the platform's outbox processor sends such
// rows in concurrent batches, which is faster and keeps no order. For signal-only topics.
func PushUngrouped() PushOption { return func(p *pushStep) { p.ungrouped = true } }

// PushMsg is a validated push message created by [NewPush] and attached to a plan with [Plan.Push].
// Prefer NewPush + plan.Push over [Push] when you want validation errors returned immediately
// inside Execute rather than deferred to plan apply time.
type PushMsg struct {
	step pushStep
}

// NewPush validates and builds a push message to attach to a plan with [Plan.Push]. Unlike [Push],
// invalid topics, types, payloads, or options return an error immediately.
func NewPush(topic, typ string, data any, opts ...PushOption) (PushMsg, error) {
	if err := pushrow.CheckTopic(topic); err != nil {
		return PushMsg{}, err
	}
	if err := pushrow.CheckType(typ); err != nil {
		return PushMsg{}, err
	}
	text, err := pushrow.Encode(data, pushrow.MaxDataBytes)
	if err != nil {
		return PushMsg{}, err
	}
	p := pushStep{topic: topic, typ: typ, data: text}
	for _, o := range opts {
		o(&p)
	}
	for _, check := range []func() error{
		func() error { return checkIf(p.id, pushrow.CheckID) },
		func() error { return checkIf(p.clientCode, pushrow.CheckClientCode) },
		func() error { return pushrow.CheckGroup(p.group) },
	} {
		if err := check(); err != nil {
			return PushMsg{}, err
		}
	}
	return PushMsg{step: p}, nil
}

// Push adds a push to clients (push contract section 2): a small message to the browsers, apps and
// devices listening on topic, written as a PUSH row of the application's outbox (contract
// amendment 17.17) in the attempt's transaction, in plan order, for the Context's client, and
// delivered by the platform's push gateway. It is sent only if the transaction commits; a failed
// attempt writes none.
// It is not an event: it is not audited, is never the result and does not count as the plan's
// event. data must marshal to a JSON object (a map, a struct, or JSON text as jsontext.Value or
// []byte), at most push.max-data-bytes (the runner's [WithPushMaxDataBytes]). A topic, type or data
// that breaks section 1 fails the run as INTERNAL / INVALID_PUSH, logged as a bug.
//
//	usecase.NewPlan(changed, usecase.Update(order, repo),
//		usecase.Push("fulfil:order:"+id, "order.updated", map[string]any{"orderId": id, "version": v}))
func Push(topic, typ string, data any, opts ...PushOption) Step {
	msg, err := NewPush(topic, typ, data, opts...)
	if err != nil {
		return pushStep{err: err}
	}
	return msg.step
}

func checkIf(v string, check func(string) error) error {
	if v == "" {
		return nil
	}
	return check(v)
}

// WithPushMaxDataBytes sets the largest push data the runner writes (push.max-data-bytes; default
// 16384, at most 65536). push.Pushes.RunnerOption passes the configured value.
func WithPushMaxDataBytes(n int) RunnerOption {
	return func(r *Runner) { r.pushMax = n }
}

func (pushStep) step()                                  {}
func (pushStep) aggregate() (fw.ClientID, Entity, bool) { return fw.ClientID{}, Entity{}, false }

// apply is never called: the runner writes a push with the Context's client (writePush).
func (pushStep) apply(context.Context, *database.Tx) (bool, error) {
	return false, errors.New("usecase: a push step is written by the runner")
}

// checkPush is step 3 for a push: refused when it was built, or larger than the runner allows.
func (r *Runner) checkPush(p pushStep) error {
	if p.err != nil {
		return p.err
	}
	if limit := r.pushMax; len(p.data) > limit {
		return &pushrow.Error{Reason: pushrow.DataTooLarge, Message: fmt.Sprintf("the data is %d bytes, more than %d", len(p.data), limit)}
	}
	return nil
}

func (r *Runner) writePush(ctx context.Context, tx *database.Tx, cx fw.Context, p pushStep) error {
	return r.outbox.WritePushes(ctx, tx, PlatformPush{Context: cx, Step: p})
}
