package metering

import (
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/metrics"
)

// conformance/outbox/outbox-usage.json is the platform's Go SDK's pinned USAGE rows, copied as
// they are (contract section 4). The framework writes the payload byte for byte. Its record always
// takes the client, the correlation id and the instant from the Context and the clock, and generates
// the id, so the vector's cases that set a writer's client apart from the record's, a message group,
// no instant, no correlation id or an id of the caller's choosing have no way in: they are skipped
// with the reason.

type usageVector struct {
	Cases []struct {
		Name             string    `json:"name"`
		WriterClientCode string    `json:"writerClientCode"`
		Usage            usageCase `json:"usage"`
		Row              struct {
			ID           string  `json:"id"`
			Type         string  `json:"type"`
			MessageGroup *string `json:"messageGroup"`
			Payload      string  `json:"payload"`
		} `json:"row"`
	} `json:"cases"`
	Invalid []struct {
		Name             string    `json:"name"`
		WriterClientCode string    `json:"writerClientCode"`
		Usage            usageCase `json:"usage"`
		Code             string    `json:"code"`
	} `json:"invalid"`
}

type usageCase struct {
	ID            string    `json:"id"`
	Meter         string    `json:"meter"`
	Quantity      int64     `json:"quantity"`
	OccurredAt    time.Time `json:"occurredAt"`
	ClientCode    string    `json:"clientCode"`
	CorrelationID string    `json:"correlationId"`
	Reference     string    `json:"reference"`
	MessageGroup  string    `json:"messageGroup"`
}

func TestUsagePayloadsAreThePlatformSDKs(t *testing.T) {
	t.Parallel()
	var v usageVector
	conformance.ReadJSON(t, "outbox/outbox-usage.json", &v)
	if len(v.Cases) == 0 || len(v.Invalid) == 0 {
		t.Fatal("outbox-usage.json has no cases")
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			client := c.Usage.ClientCode // the Context's client: the record's, else the writer's
			if client == "" {
				client = c.WriterClientCode
			}
			got := usagePayload(c.Row.ID, c.Usage.Meter, c.Usage.Quantity, c.Usage.OccurredAt, client, c.Usage.CorrelationID, c.Usage.Reference)
			conformance.EqualBytes(t, "outbox-usage.json "+c.Name, []byte(c.Row.Payload), []byte(got))
			if c.Row.Type != "USAGE" {
				t.Errorf("type %s", c.Row.Type)
			}
			if c.Row.MessageGroup != nil {
				t.Logf("message group %q not compared: the framework writes USAGE rows without one", *c.Row.MessageGroup)
			}
		})
	}
}

func TestUsageRefusalsAreThePlatformSDKs(t *testing.T) {
	t.Parallel()
	var v usageVector
	conformance.ReadJSON(t, "outbox/outbox-usage.json", &v)
	clock := fwtest.NewClock(time.Date(2026, 12, 4, 10, 15, 30, 0, time.UTC))
	reg, err := metrics.NewRegistry()
	if err != nil {
		t.Fatal(err)
	}
	recorded, err := reg.Counter("fw_usage_recorded_total", "USAGE rows written.", "meter")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Invalid {
		t.Run(c.Name, func(t *testing.T) {
			spec := &meterSpec{code: c.Usage.Meter, unit: "count", name: "A meter"}
			if c.Code == "METER_INVALID" {
				// a meter is declared in code: a malformed one is a start-up problem of Build
				if len(spec.problems("")) == 0 {
					t.Fatalf("the meter %q is accepted", c.Usage.Meter)
				}
				return
			}
			m := &Meters{meters: map[string]*meterSpec{spec.code: spec}, ids: fw.NewIds(clock), clock: clock, recorded: recorded}
			client := c.Usage.ClientCode
			if client == "" {
				client = c.WriterClientCode
			}
			correlation := c.Usage.CorrelationID
			switch {
			case c.Usage.ID != "":
				t.Skip("the framework generates the id: a caller cannot set one")
			case c.Usage.OccurredAt.IsZero():
				t.Skip("the instant is always the clock's")
			case correlation == "":
				t.Skip("a Context always has a correlation id")
			case strings.TrimSpace(client) == "":
				t.Skip("a Context always has a client")
			}
			cx := fw.ContextFor(fw.MustClientID(client)).WithCorrelation(fw.MustCorrelationID(correlation))
			var opts []RecordOption
			if c.Usage.Reference != "" {
				opts = append(opts, Reference(c.Usage.Reference))
			}
			if step, err := m.Record(cx, Meter{spec: spec}, c.Usage.Quantity, opts...); err == nil {
				t.Fatalf("Record accepted %s: %v", c.Code, step)
			}
		})
	}
}
