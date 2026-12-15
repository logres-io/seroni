// Package meteringtest is test support for an application's metering: a stand-in for the
// platform's quota check, with the answers a test sets, and a reader of the USAGE rows a use case
// wrote to the outbox. In production the platform answers checks and its outbox processor
// delivers the rows; the service reads back only the rows the platform refused (to count them).
//
//	platform := meteringtest.New("orders")
//	platform.Answer("acme", "orders:fulfilment:shipment:dispatched", metering.Reply{
//		Exceeded: true, Quota: 100, Used: 100, Window: metering.WindowMonth, WindowEndsAt: monthEnd,
//	})
//	meters, err := metering.Build(ctx, b, declared, metering.WithPlatform(platform), metering.WithDatabase(db))
//	// ... run the use case ...
//	usage, err := meteringtest.Recorded(ctx, db)
package meteringtest

import (
	"context"
	"encoding/json/v2"
	"fmt"
	"sync"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/metering"
)

// Platform stands in for the platform's check. Every check is allowed with no quota unless the test
// set an answer for the client and meter, or made every check fail. Safe for concurrent use.
type Platform struct {
	application string

	mu        sync.Mutex
	disabled  bool
	answers   map[[2]string]metering.Reply
	err       error
	questions []metering.Question
}

var _ metering.Platform = (*Platform)(nil)

// New returns a stand-in for the platform of the application with the given code (the first segment
// of its meters).
func New(application string) *Platform {
	return &Platform{application: application, answers: map[[2]string]metering.Reply{}}
}

// Application returns the application's code.
func (p *Platform) Application() string { return p.application }

// Enabled is true unless [Platform.Disable] was called.
func (p *Platform) Enabled() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return !p.disabled
}

// Disable makes the stand-in a disabled FlowCatalyst module, which the platform driver refuses.
func (p *Platform) Disable() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.disabled = true
}

// Answer sets the reply to every later check for client (its code) and meter.
func (p *Platform) Answer(client, meter string, r metering.Reply) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.answers[[2]string{client, meter}] = r
}

// Fail makes every later check fail with err, as a platform that cannot be asked (a
// *metering.RefusedError for one that refuses the check); nil answers again.
func (p *Platform) Fail(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.err = err
}

// Questions returns the checks the platform was asked, in order (a cached answer asks nothing).
func (p *Platform) Questions() []metering.Question {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]metering.Question(nil), p.questions...)
}

// Check records the question and answers it.
func (p *Platform) Check(ctx context.Context, q metering.Question) (metering.Reply, error) {
	if err := ctx.Err(); err != nil {
		return metering.Reply{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.questions = append(p.questions, q)
	if p.err != nil {
		return metering.Reply{}, p.err
	}
	return p.answers[[2]string{q.ClientCode, q.Meter}], nil
}

// Usage is a USAGE row of the outbox.
type Usage struct {
	// ID is the row's id, the entry's id on the platform.
	ID string
	// Meter, Quantity, OccurredAt, ClientCode, CorrelationID and Reference are the payload's.
	Meter         string
	Quantity      int64
	OccurredAt    time.Time
	ClientCode    string
	CorrelationID string
	Reference     string
	// Client is the row's client_id column.
	Client string
	// Payload is the payload as it lies in the row: the platform's batch item, byte for byte.
	Payload string
}

// Recorded returns every USAGE row of db's outbox, delivered or not, in the order written.
func Recorded(ctx context.Context, db *database.DB) ([]Usage, error) {
	rows, err := db.Pool().Query(ctx,
		"SELECT id, coalesce(client_id, ''), payload FROM outbox_messages WHERE type = 'USAGE' ORDER BY created_at, id")
	if err != nil {
		return nil, fmt.Errorf("meteringtest: %w", err)
	}
	defer rows.Close()
	var out []Usage
	for rows.Next() {
		var u Usage
		if err := rows.Scan(&u.ID, &u.Client, &u.Payload); err != nil {
			return nil, fmt.Errorf("meteringtest: %w", err)
		}
		var item struct {
			Meter         string    `json:"meter"`
			Quantity      int64     `json:"quantity"`
			OccurredAt    time.Time `json:"occurredAt"`
			ClientCode    string    `json:"clientCode"`
			CorrelationID string    `json:"correlationId"`
			Reference     string    `json:"reference"`
		}
		if err := json.Unmarshal([]byte(u.Payload), &item); err != nil {
			return nil, fmt.Errorf("meteringtest: the USAGE row %s cannot be read: %w", u.ID, err)
		}
		u.Meter, u.Quantity, u.OccurredAt = item.Meter, item.Quantity, item.OccurredAt
		u.ClientCode, u.CorrelationID, u.Reference = item.ClientCode, item.CorrelationID, item.Reference
		out = append(out, u)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("meteringtest: %w", err)
	}
	return out, nil
}
