package logres

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/mail"
)

// MailTypes provides the application's declared message types for the definition sync: both
// *mail.Declared and *mail.Mails implement it.
type MailTypes interface {
	Types() []mail.Type
}

// WithMail gives the module the application's message types (mail contract section 2): Build
// checks that each code starts with flowcatalyst.application, and sync (and sync on boot) sends
// them to POST /api/applications/{app}/mail-types/sync as the category [CategoryMailTypes], after
// the event types.
func WithMail(m MailTypes) BuildOption { return func(c *buildConfig) { c.mail = m } }

// mailTypeProblems reports the declared message types whose code does not name the application.
func mailTypeProblems(m MailTypes, app string) []fw.Problem {
	if m == nil {
		return nil
	}
	var ps []fw.Problem
	for _, t := range m.Types() {
		if first, _, _ := strings.Cut(t.Code(), ":"); first != app {
			ps = append(ps, fw.Problem{Module: ModuleID, Key: t.Code(), Message: "mail type code must start with the application '" + app + "'"})
		}
	}
	return ps
}

// mailTypeItem is one message type of the mail-type sync.
type mailTypeItem struct {
	Code                string `json:"code"`
	Name                string `json:"name"`
	Description         string `json:"description,omitempty"`
	RepeatWindowSeconds int64  `json:"repeatWindowSeconds"`
}

type mailTypeSyncRequest struct {
	MailTypes []mailTypeItem `json:"mailTypes"`
}

type mailTypeSyncResponse struct {
	Created     int      `json:"created"`
	Updated     int      `json:"updated"`
	Deleted     int      `json:"deleted"`
	SyncedCodes []string `json:"syncedCodes"`
}

// syncMailTypes sends the declared message types (POST /api/applications/{app}/mail-types/sync,
// the shape of the SDK's event-type sync, never removing unlisted types). The repeat window is
// the declared default: the platform keeps an operator's value over it. A dry run reports the
// codes and makes no request.
func (p *Platform) syncMailTypes(ctx context.Context, mode SyncMode) CategoryResult {
	types := p.cfg.mail.Types()
	if len(types) == 0 {
		return CategoryResult{Category: CategoryMailTypes, Outcome: OutcomeSkipped}
	}
	body := mailTypeSyncRequest{MailTypes: make([]mailTypeItem, len(types))}
	codes := make([]string, len(types))
	for i, t := range types {
		codes[i] = t.Code()
		body.MailTypes[i] = mailTypeItem{Code: t.Code(), Name: t.Name(), Description: t.Description(), RepeatWindowSeconds: int64(t.RepeatWindow().Seconds())}
	}
	res := CategoryResult{Category: CategoryMailTypes, Sent: len(codes), Codes: codes}
	if mode == SyncDryRun {
		res.Outcome = OutcomeWouldSync
		return res
	}
	answer, err := p.client.http.call(ctx, "POST", "/api/applications/"+pathSegment(p.client.app.String())+"/mail-types/sync", nil, body)
	if err != nil {
		res.Outcome, res.Message = OutcomeFailed, err.Error()
		return res
	}
	var out mailTypeSyncResponse
	if len(answer) > 0 {
		if err := json.Unmarshal(answer, &out); err != nil {
			res.Outcome, res.Message = OutcomeFailed, fmt.Sprintf("the platform's answer to the mail-type sync cannot be read: %v", err)
			return res
		}
	}
	res.Outcome = OutcomeSynced
	res.Created, res.Updated, res.Deleted = out.Created, out.Updated, out.Deleted
	if len(out.SyncedCodes) > 0 {
		res.Codes = out.SyncedCodes
	}
	return res
}

// The mail outcome event types the platform emits (mail contract section 9).
const (
	MailSentEvent       = "platform:mail:delivery:sent"
	MailDeliveredEvent  = "platform:mail:delivery:delivered"
	MailBouncedEvent    = "platform:mail:delivery:bounced"
	MailComplainedEvent = "platform:mail:delivery:complained"
	MailDroppedEvent    = "platform:mail:delivery:dropped"
	MailTypePausedEvent = "platform:mail:type:paused"
	// MailTypeResumedEvent is the event of a paused type that an operator resumed.
	MailTypeResumedEvent = "platform:mail:type:resumed"
	// MailOutcomePattern is the dispatch pattern of every mail outcome event.
	MailOutcomePattern = "platform:mail:*"
)

// MailOutcomeEvents returns the mail outcome event types, in the contract's order: the event types
// of the subscription [OnMailOutcomes] declares.
func MailOutcomeEvents() []string {
	return []string{
		MailSentEvent, MailDeliveredEvent, MailBouncedEvent, MailComplainedEvent, MailDroppedEvent,
		MailTypePausedEvent, MailTypeResumedEvent,
	}
}

// MailDropReason is why the platform dropped a delivery (mail contract section 7).
type MailDropReason string

// The drop reasons.
const (
	MailDropRepeat           MailDropReason = "REPEAT"
	MailDropSuppressed       MailDropReason = "SUPPRESSED"
	MailDropRecipientLimited MailDropReason = "RECIPIENT_LIMITED"
	MailDropLimited          MailDropReason = "LIMITED"
	MailDropSandboxed        MailDropReason = "SANDBOXED"
	MailDropExpired          MailDropReason = "EXPIRED"
)

// MailDelivery is what every delivery outcome carries: the message id (the id the framework wrote
// the MAIL row with), the message type, the reference, the client and the recipient's address,
// in clear (mail contract ruling 9). The address is personal data: do not log it.
type MailDelivery struct {
	MessageID  string `json:"messageId"`
	Type       string `json:"type"`
	Reference  string `json:"reference,omitempty"`
	ClientCode string `json:"clientCode,omitempty"`
	Recipient  string `json:"recipient"`
}

// MailTypeChange is what a paused or resumed type carries: the message type and the client it was
// paused for ("" for every client).
type MailTypeChange struct {
	Type       string `json:"type"`
	ClientCode string `json:"clientCode,omitempty"`
}

// MailOutcome is one mail outcome event, decoded: [MailSent], [MailDelivered], [MailBounced],
// [MailComplained], [MailDropped], [MailTypePaused] or [MailTypeResumed].
//
//sumtype:decl
type MailOutcome interface {
	// EventType returns the outcome's event type.
	EventType() string
	mailOutcome()
}

// MailSent is the outcome: the provider accepted the delivery.
type MailSent struct {
	MailDelivery `json:",inline"`
}

// MailDelivered is the outcome: the provider reported the delivery delivered.
type MailDelivered struct {
	MailDelivery `json:",inline"`
}

// MailBounced is the outcome: the delivery bounced; Permanent for a hard bounce, which puts the address on the
// client's suppression list.
type MailBounced struct {
	MailDelivery `json:",inline"`
	Permanent    bool `json:"permanent"`
}

// MailComplained is the outcome: the recipient marked the mail as spam; the address is suppressed.
type MailComplained struct {
	MailDelivery `json:",inline"`
}

// MailDropped is the outcome: the platform did not send the delivery, for Reason.
type MailDropped struct {
	MailDelivery `json:",inline"`
	Reason       MailDropReason `json:"reason"`
}

// MailTypePaused is the event: the type was paused (by an operator, or for a surge of deliveries for a client);
// its deliveries are held until it is resumed, or expire.
type MailTypePaused struct {
	MailTypeChange `json:",inline"`
}

// MailTypeResumed is the event: a paused type was resumed.
type MailTypeResumed struct {
	MailTypeChange `json:",inline"`
}

// EventType returns [MailSentEvent].
func (MailSent) EventType() string { return MailSentEvent }

// EventType returns [MailDeliveredEvent].
func (MailDelivered) EventType() string { return MailDeliveredEvent }

// EventType returns [MailBouncedEvent].
func (MailBounced) EventType() string { return MailBouncedEvent }

// EventType returns [MailComplainedEvent].
func (MailComplained) EventType() string { return MailComplainedEvent }

// EventType returns [MailDroppedEvent].
func (MailDropped) EventType() string { return MailDroppedEvent }

// EventType returns [MailTypePausedEvent].
func (MailTypePaused) EventType() string { return MailTypePausedEvent }

// EventType returns [MailTypeResumedEvent].
func (MailTypeResumed) EventType() string { return MailTypeResumedEvent }

func (MailSent) mailOutcome()        {}
func (MailDelivered) mailOutcome()   {}
func (MailBounced) mailOutcome()     {}
func (MailComplained) mailOutcome()  {}
func (MailDropped) mailOutcome()     {}
func (MailTypePaused) mailOutcome()  {}
func (MailTypeResumed) mailOutcome() {}

// decodeMailOutcome decodes the data of a mail outcome event; false for an event type this
// version does not know.
func decodeMailOutcome(eventType string, data jsontext.Value) (MailOutcome, bool, error) {
	switch eventType {
	case MailSentEvent:
		return decodeAs[MailSent](data)
	case MailDeliveredEvent:
		return decodeAs[MailDelivered](data)
	case MailBouncedEvent:
		return decodeAs[MailBounced](data)
	case MailComplainedEvent:
		return decodeAs[MailComplained](data)
	case MailDroppedEvent:
		return decodeAs[MailDropped](data)
	case MailTypePausedEvent:
		return decodeAs[MailTypePaused](data)
	case MailTypeResumedEvent:
		return decodeAs[MailTypeResumed](data)
	}
	return nil, false, nil
}

func decodeAs[T MailOutcome](data jsontext.Value) (MailOutcome, bool, error) {
	var o T
	if err := json.Unmarshal(data, &o); err != nil {
		return nil, true, err
	}
	return o, true, nil
}

// MailOutcomeHandler handles one mail outcome. A delivery is handled at least once: do the work
// inside [Once] with meta, as every receiver does. It answers like a dispatch handler: [Ack],
// [Defer] or [Reject], or an error (503, delivered again).
type MailOutcomeHandler func(ctx context.Context, cx fw.Context, meta DeliveryMeta, o MailOutcome) (DispatchResult, error)

// MailOutcomesEndpoint is the named dispatch endpoint an application usually receives its mail
// outcomes on.
const MailOutcomesEndpoint = "mail-outcomes"

// OnMailOutcomes receives the platform's mail outcome events (mail contract section 9) on the named
// dispatch endpoint POST {flowcatalyst.receivers.path}/dispatch/{endpoint}, never chained inside
// another handler: it registers h there for [MailOutcomePattern], and declares the subscription that
// delivers them, code "mail-outcomes" for the endpoint of that name and "mail-outcomes-{endpoint}"
// otherwise (a dot in the endpoint becomes a dash), to the event types of [MailOutcomeEvents],
// targeted at the endpoint's path. The platform delivers an application the outcomes of its own
// mails only, each for the mail's client, so h runs in that client's Context.
//
// The data is decoded into the outcome's type before h runs; data that does not decode answers
// Reject. An outcome event type this version does not know is acknowledged and logged at WARN,
// without its data.
//
// Call it in the build function, after [Build] and before [Platform.Routes]. With
// flowcatalyst.enabled true it needs flowcatalyst.subscription-target-base-url (a *fw.StartupError
// otherwise); with the module disabled it registers the handler and declares nothing.
func OnMailOutcomes(p *Platform, endpoint string, h MailOutcomeHandler) error {
	if h == nil {
		return fmt.Errorf("OnMailOutcomes needs a handler")
	}
	if p.client.Enabled() && p.targetBase == "" {
		return &fw.StartupError{Problems: []fw.Problem{{
			Module: ModuleID, Key: p.s.targetBaseURL.Setting().Key(),
			Message: "required to receive mail outcomes: the subscription delivers them to this service's own named dispatch endpoint",
		}}}
	}
	code := "mail-outcomes"
	if endpoint != MailOutcomesEndpoint {
		code += "-" + strings.ReplaceAll(endpoint, ".", "-")
	}
	for _, s := range p.catalog.subscriptions {
		if s.Code == code {
			return fmt.Errorf("a subscription '%s' is already declared: receive mail outcomes once per endpoint", code)
		}
	}
	err := p.recv.OnDispatchRawNamed(endpoint, MailOutcomePattern, func(ctx context.Context, cx fw.Context, d Delivery[jsontext.Value]) (DispatchResult, error) {
		data := d.Data
		if !d.HasData {
			data = jsontext.Value("{}")
		}
		o, known, err := decodeMailOutcome(d.Meta.EventType, data)
		switch {
		case !known:
			p.log.WarnContext(ctx, "flowcatalyst: a mail outcome of a type this version does not know was acknowledged",
				"event_type", d.Meta.EventType, "job_id", d.Meta.JobID)
			return Ack{}, nil
		case err != nil:
			return Reject{Reason: "the data of " + d.Meta.EventType + " does not decode into its mail outcome"}, nil
		}
		return h(ctx, cx, d.Meta, o)
	})
	if err != nil {
		return err
	}
	if !p.client.Enabled() {
		return nil
	}
	p.catalog.subscriptions = append(p.catalog.subscriptions, Subscription{
		Code: code, Name: "Mail outcomes (" + endpoint + ")",
		Description: "The platform's mail outcome events for this application's mails, delivered to its named dispatch endpoint '" + endpoint + "'.",
		Target:      p.s.rPath.Get(p.b) + "/dispatch/" + endpoint,
		EventTypes:  MailOutcomeEvents(),
	})
	return nil
}
