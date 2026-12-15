package metering

import (
	"context"
	"encoding/json/v2"
	"log/slog"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// The log driver (contract section 8).
const (
	// LogLoopName is the name of the loop that stands in for delivery with the log driver (health
	// check background:metering-log). It exists only with metering.driver=log.
	LogLoopName = "metering-log"
	// LogPollInterval is how often the log driver looks for USAGE rows.
	LogPollInterval = time.Second
	// logBatch bounds the rows one pass takes.
	logBatch = 500
)

// takeUsage marks up to $2 pending USAGE rows handled (status 1, as the platform's outbox
// processor marks a row it has sent) and returns their payloads, oldest first. A row another
// process holds is left for the next pass.
const takeUsage = `UPDATE outbox_messages SET status = 1, updated_at = $1
WHERE id IN (
  SELECT id FROM outbox_messages WHERE type = 'USAGE' AND status = 0
  ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED
)
RETURNING id, payload`

// serveLog starts the loop that stands in for delivery: each USAGE row committed to the outbox is
// logged once at INFO, with the meter, the quantity and the client, and marked handled.
func (m *Meters) serveLog(ctx context.Context, b *fw.Boot, db *database.DB) {
	m.log.InfoContext(ctx, "metering: the log driver logs each USAGE row in place of delivery and allows every check; in production usage goes to the platform",
		slog.String("environment", b.Environment()))
	b.Loop(LogLoopName, background.Options{Interval: LogPollInterval}, func(ctx context.Context, _ background.Tick) error {
		return m.logPass(ctx, db)
	})
}

func (m *Meters) logPass(ctx context.Context, db *database.DB) error {
	rows, err := db.Pool().Query(ctx, takeUsage, m.clock.Now(), logBatch)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, payload string
		if err := rows.Scan(&id, &payload); err != nil {
			return err
		}
		var item struct {
			Meter      string `json:"meter"`
			Quantity   int64  `json:"quantity"`
			ClientCode string `json:"clientCode"`
		}
		if err := json.Unmarshal([]byte(payload), &item); err != nil {
			m.log.ErrorContext(ctx, "metering: a USAGE row cannot be read; marked handled", slog.String("id", id))
			continue
		}
		m.log.InfoContext(ctx, "usage recorded (log driver)", slog.String("meter", item.Meter),
			slog.Int64("quantity", item.Quantity), slog.String("client", item.ClientCode), slog.String("id", id))
	}
	return rows.Err()
}
