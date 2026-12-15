package metering

import (
	"context"
	"encoding/json/v2"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// Refused USAGE rows (contract section 4, owner ruling 2026-12-04): the framework reads its own
// outbox for the rows the platform's outbox processor refused.
const (
	// RefusalsLoopName is the name of the loop that counts refused USAGE rows (health check
	// background:metering-refusals). It exists only with the platform driver and a
	// metering.refusals.interval above zero.
	RefusalsLoopName = "metering-refusals"
	// RefusalsLockName is the service lock that admits one replica to a pass of the loop, when the
	// module was built with [WithLocks].
	RefusalsLockName = "fw-metering-refusals"
	// RefusalCountedKey is the key the module adds to a refused row's headers column when it has
	// counted the row; a row that has it is never counted again. The platform reads only
	// traceparent and tracestate from that column.
	RefusalCountedKey = "fw-usage-refusal-counted"
	// RefusalsPerPass bounds the rows one pass counts.
	RefusalsPerPass = 200

	// refusalsLease is the lease of the loop's lock, refreshed while a pass runs.
	refusalsLease = time.Minute
	// unknownCode is the code label of a refusal whose stored message names no code.
	unknownCode = "UNKNOWN"
	// undeclaredMeter is the meter label of a row whose meter this build does not declare (or whose
	// payload cannot be read): the label stays within the declared meters.
	undeclaredMeter = "undeclared"
)

// takeRefusals marks up to $2 USAGE rows the platform's processor refused (status 2 BAD_REQUEST
// or 5 FORBIDDEN, both terminal) and not yet counted, by adding RefusalCountedKey to their headers,
// and returns them. Nothing the platform wrote changes: not the status, the message, the retry
// count or updated_at. A row another process holds is left for the next pass; the mark and the
// read are one statement, so a row is returned to one pass only.
const takeRefusals = `UPDATE outbox_messages o
   SET headers = COALESCE(o.headers, '{}'::jsonb) || jsonb_build_object('` + RefusalCountedKey + `', $1::text)
  FROM (SELECT id FROM outbox_messages
         WHERE type = 'USAGE' AND status IN (2, 5) AND headers -> '` + RefusalCountedKey + `' IS NULL
         ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED) r
 WHERE o.id = r.id
RETURNING o.id, o.status, COALESCE(o.error_message, ''), o.payload, COALESCE(o.client_id, '')`

// serveRefusals starts the loop that counts the refused USAGE rows, every interval, behind gate
// (nil: every replica looks; the statement still hands each row to one pass).
func (m *Meters) serveRefusals(b *fw.Boot, db *database.DB, every time.Duration, gate background.Gate) {
	b.Loop(RefusalsLoopName, background.Options{
		Interval: every, InitialDelay: every, Jitter: every / 10, Gate: gate,
	}, func(ctx context.Context, _ background.Tick) error {
		_, err := m.refusalsPass(ctx, db)
		return err
	})
}

// refusalsPass counts and logs the refused USAGE rows not counted before, at most RefusalsPerPass,
// and returns how many it counted. A row is counted after the statement that marks it has
// committed: a process that stops in between has marked a row it did not count (never the
// reverse), so no row is counted twice.
func (m *Meters) refusalsPass(ctx context.Context, db *database.DB) (int, error) {
	rows, err := db.Pool().Query(ctx, takeRefusals, m.clock.Now().UTC().Format(time.RFC3339Nano), RefusalsPerPass)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	type refused struct {
		id, message, payload, client string
		status                       int16
	}
	var got []refused
	for rows.Next() {
		var r refused
		if err := rows.Scan(&r.id, &r.status, &r.message, &r.payload, &r.client); err != nil {
			return 0, err
		}
		got = append(got, r)
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	for _, r := range got {
		meter, code := m.refusedMeter(r.payload), refusalCode(r.message)
		m.refused.With(meter, code).Inc()
		m.log.ErrorContext(ctx, "usage refused by the platform: the row is kept and not retried; this is a bug in the application",
			slog.String("id", r.id), slog.String("meter", meter), slog.String("code", code),
			slog.String("status", refusalStatus(r.status)), slog.String("client", r.client))
	}
	return len(got), nil
}

// refusedMeter is the meter of a refused row's payload when this build declares it, else
// undeclaredMeter.
func (m *Meters) refusedMeter(payload string) string {
	var item struct {
		Meter string `json:"meter"`
	}
	if err := json.Unmarshal([]byte(payload), &item); err != nil {
		return undeclaredMeter
	}
	if _, ok := m.meters[item.Meter]; !ok {
		return undeclaredMeter
	}
	return item.Meter
}

func refusalStatus(s int16) string {
	if s == 5 {
		return "FORBIDDEN"
	}
	return "BAD_REQUEST"
}

// refusalCodeAt is a code at the start of a stored message: the platform's answer starts with it
// ("METER_NOT_FOUND: no meter ..."), as do the processor's own refusals ("PAYLOAD_TOO_LARGE: ...").
var refusalCodeAt = regexp.MustCompile(`^([A-Z][A-Z0-9_]{0,63}):`)

// refusalCode is the code of a refused row's stored message: the processor's markers ("[blocking] ",
// "[skipped by operator] ", "[skipped before upgrade] ") are passed over, and the code is the
// upper-case word before the first colon. A message that starts otherwise is "UNKNOWN". The rest
// of the message is never used: it is the platform's text.
func refusalCode(message string) string {
	rest := message
	for range 3 {
		if !strings.HasPrefix(rest, "[") {
			break
		}
		end := strings.Index(rest, "] ")
		if end < 0 {
			break
		}
		rest = rest[end+2:]
	}
	if m := refusalCodeAt.FindStringSubmatch(rest); m != nil {
		return m[1]
	}
	return unknownCode
}
