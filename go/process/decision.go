// Package process implements event-driven Process Managers for Go services
// (docs/contracts/process-managers.md). A Go Process Manager can run either as:
//   - a stateless Remote Decision Handler coordinated by the FlowCatalyst platform, or
//   - a self-hosted in-app Process Manager backed by the service's own PostgreSQL.
package process

import (
	"encoding/json"
	"fmt"
	"time"
)

// TerminalOutcome classifies terminal states of a Process Manager.
type TerminalOutcome string

// Standard terminal outcomes for a Process Manager state.
const (
	OutcomeCompleted TerminalOutcome = "COMPLETED"
	OutcomeCancelled TerminalOutcome = "CANCELLED"
	OutcomeFailed    TerminalOutcome = "FAILED"
)

// WhenMissing controls missing-instance handling on incoming events.
type WhenMissing string

// Policies controlling how events for an unknown process instance are handled.
const (
	StartIfMissing  WhenMissing = "START_IF_MISSING"
	DeferIfMissing  WhenMissing = "DEFER_IF_MISSING"
	IgnoreIfMissing WhenMissing = "IGNORE_IF_MISSING"
)

// DecisionOutcome is the wire outcome of a stateless DecisionResponse.
type DecisionOutcome string

// Wire outcome values returned by DecisionResponse.
const (
	DecisionTransition DecisionOutcome = "TRANSITION"
	DecisionNoOp       DecisionOutcome = "NO_OP"
	DecisionDefer      DecisionOutcome = "DEFER"
	DecisionFail       DecisionOutcome = "FAIL"
)

// DecisionRequest matches the platform Decision wire contract (section 5.2).
type DecisionRequest struct {
	ProtocolVersion int                 `json:"protocolVersion"`
	ProcessCode     string              `json:"processCode"`
	ProcessVersion  int                 `json:"processVersion"`
	ScenarioCode    string              `json:"scenarioCode,omitempty"`
	Instance        DecisionInstanceRef `json:"instance"`
	Trigger         DecisionTriggerRef  `json:"trigger"`
}

// DecisionInstanceRef is the instance state snapshot passed to a handler.
type DecisionInstanceRef struct {
	ID            string            `json:"id"`
	ClientID      string            `json:"clientId"`
	ClientCode    string            `json:"clientCode,omitempty"`
	IsNew         bool              `json:"isNew"`
	State         string            `json:"state"`
	Version       int               `json:"version"`
	CorrelationID string            `json:"correlationId"`
	Keys          map[string]string `json:"keys"`
	Flags         []string          `json:"flags"`
	Data          json.RawMessage   `json:"data,omitempty"`
	CreatedAt     time.Time         `json:"createdAt"`
}

// DecisionTriggerRef describes the triggering event or timeout.
type DecisionTriggerRef struct {
	Kind         string          `json:"kind"`
	EventID      string          `json:"eventId,omitempty"`
	EventType    string          `json:"eventType,omitempty"`
	OccurredAt   time.Time       `json:"occurredAt"`
	TimeoutLabel string          `json:"timeoutLabel,omitempty"`
	Data         json.RawMessage `json:"data,omitempty"`
}

// TypedInstance gives a strongly-typed view of the Process Instance to Go handlers.
type TypedInstance[S any] struct {
	Raw  DecisionInstanceRef
	Data S
}

// Key returns one active correlated key value.
func (i TypedInstance[S]) Key(name string) string {
	if i.Raw.Keys == nil {
		return ""
	}
	return i.Raw.Keys[name]
}

// DecisionJobOutput is one DispatchJob requested by a handler.
type DecisionJobOutput struct {
	Code                 string          `json:"code"`
	MessageGroup         string          `json:"messageGroup,omitempty"`
	IdempotencyKeySuffix string          `json:"idempotencyKeySuffix,omitempty"`
	ScheduledFor         *time.Time      `json:"scheduledFor,omitempty"`
	Payload              json.RawMessage `json:"payload,omitempty"`
}

// DecisionEventOutput is one domain event requested by a handler.
type DecisionEventOutput struct {
	EventType string          `json:"eventType"`
	Subject   string          `json:"subject,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
}

// DecisionTimeout sets or overrides the state timeout.
type DecisionTimeout struct {
	After string `json:"after"`
	Label string `json:"label,omitempty"`
}

// DecisionResponse is the wire response returned to the coordinator.
type DecisionResponse struct {
	Outcome      DecisionOutcome       `json:"outcome"`
	NextState    string                `json:"nextState,omitempty"`
	Data         json.RawMessage       `json:"data,omitempty"`
	BindKeys     map[string]string     `json:"bindKeys,omitempty"`
	SetFlags     []string              `json:"setFlags,omitempty"`
	Attributes   map[string]string     `json:"attributes,omitempty"`
	DispatchJobs []DecisionJobOutput   `json:"dispatchJobs,omitempty"`
	Events       []DecisionEventOutput `json:"events,omitempty"`
	Timeout      *DecisionTimeout      `json:"timeout,omitempty"`
	DelaySeconds int                   `json:"delaySeconds,omitempty"`
	Reason       string                `json:"reason,omitempty"`
	ErrorCode    string                `json:"errorCode,omitempty"`
	Message      string                `json:"message,omitempty"`
}

// Decision is the fluent typed decision returned by Go event handlers.
type Decision[S any] struct {
	resp DecisionResponse
	data *S
}

// GoTo transitions the instance to nextState with updated state data.
func GoTo[S any](nextState string, data S) *Decision[S] {
	d := data
	return &Decision[S]{
		resp: DecisionResponse{Outcome: DecisionTransition, NextState: nextState},
		data: &d,
	}
}

// NoOp acknowledges the event without changing state.
func NoOp[S any]() *Decision[S] {
	return &Decision[S]{resp: DecisionResponse{Outcome: DecisionNoOp}}
}

// Defer asks the platform to redeliver the event after delay.
func Defer[S any](delay time.Duration, reason string) *Decision[S] {
	secs := max(int(delay.Seconds()), 1)
	return &Decision[S]{resp: DecisionResponse{Outcome: DecisionDefer, DelaySeconds: secs, Reason: reason}}
}

// Fail marks the instance FAILED with a non-retryable business error code.
func Fail[S any](code, message string) *Decision[S] {
	return &Decision[S]{resp: DecisionResponse{Outcome: DecisionFail, ErrorCode: code, Message: message}}
}

// BindKey binds an additional dynamic correlation key to this instance.
func (d *Decision[S]) BindKey(key, value string) *Decision[S] {
	if d.resp.BindKeys == nil {
		d.resp.BindKeys = map[string]string{}
	}
	d.resp.BindKeys[key] = value
	return d
}

// SetFlag records a join-barrier flag on this instance.
func (d *Decision[S]) SetFlag(flag string) *Decision[S] {
	d.resp.SetFlags = append(d.resp.SetFlags, flag)
	return d
}

// Attribute sets a searchable business attribute on this instance.
func (d *Decision[S]) Attribute(name, value string) *Decision[S] {
	if d.resp.Attributes == nil {
		d.resp.Attributes = map[string]string{}
	}
	d.resp.Attributes[name] = value
	return d
}

// Dispatch requests one outgoing DispatchJob.
func (d *Decision[S]) Dispatch(code string, payload any, messageGroup string) *Decision[S] {
	b, _ := json.Marshal(payload)
	d.resp.DispatchJobs = append(d.resp.DispatchJobs, DecisionJobOutput{
		Code:         code,
		MessageGroup: messageGroup,
		Payload:      b,
	})
	return d
}

// Timeout overrides the state timeout.
func (d *Decision[S]) Timeout(after time.Duration, label string) *Decision[S] {
	d.resp.Timeout = &DecisionTimeout{After: formatDuration(after), Label: label}
	return d
}

// ToResponse marshals the typed data and returns the wire DecisionResponse.
func (d *Decision[S]) ToResponse() (DecisionResponse, error) {
	out := d.resp
	if d.data != nil {
		b, err := json.Marshal(*d.data)
		if err != nil {
			return DecisionResponse{}, fmt.Errorf("marshal process state: %w", err)
		}
		out.Data = b
	}
	return out, nil
}

func formatDuration(d time.Duration) string {
	secs := int64(d.Seconds())
	if secs <= 0 {
		return "1s"
	}
	if secs%3600 == 0 {
		return fmt.Sprintf("%dh", secs/3600)
	}
	if secs%60 == 0 {
		return fmt.Sprintf("%dm", secs/60)
	}
	return fmt.Sprintf("%ds", secs)
}
