package usecasetest

import (
	"encoding/json/v2"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
)

// OutboxEvent is one decoded EVENT row from outbox_messages.
type OutboxEvent[E any] struct {
	ID              string
	Type            event.Type
	Source          string
	Subject         string
	CorrelationID   string
	CausationID     string
	DeduplicationID string
	MessageGroup    string
	ClientCode      string
	Data            E
	RawData         []byte
	Headers         map[string]string
}

type rawEventEnvelope struct {
	Type            string `json:"type"`
	Source          string `json:"source"`
	Subject         string `json:"subject"`
	Data            string `json:"data"`
	CorrelationID   string `json:"correlationId"`
	CausationID     string `json:"causationId"`
	DeduplicationID string `json:"deduplicationId"`
	MessageGroup    string `json:"messageGroup"`
	ClientCode      string `json:"clientCode"`
}

// OutboxEvents reads all EVENT rows of type typ from outbox_messages (oldest first) and decodes
// each row's JSON event data into E, eliminating manual double-decoded JSON SQL queries in tests.
func OutboxEvents[E any](t testing.TB, db *database.DB, typ event.Type) []OutboxEvent[E] {
	t.Helper()
	rows, err := db.Pool().Query(t.Context(),
		`SELECT id, payload, COALESCE(headers::text, '') FROM outbox_messages WHERE type = 'EVENT' ORDER BY created_at, id`)
	if err != nil {
		t.Fatalf("usecasetest.OutboxEvents: query outbox_messages: %v", err)
	}
	defer rows.Close()

	want := typ.String()
	var out []OutboxEvent[E]
	for rows.Next() {
		var id, payload, rawHeaders string
		if err := rows.Scan(&id, &payload, &rawHeaders); err != nil {
			t.Fatalf("usecasetest.OutboxEvents: scan row: %v", err)
		}
		var env rawEventEnvelope
		if err := json.Unmarshal([]byte(payload), &env); err != nil {
			t.Fatalf("usecasetest.OutboxEvents: decode envelope %s: %v", id, err)
		}
		if env.Type != want {
			continue
		}
		var data E
		if err := json.Unmarshal([]byte(env.Data), &data); err != nil {
			t.Fatalf("usecasetest.OutboxEvents: decode data for %s (%s) into %T: %v\ndata: %s", id, want, data, err, env.Data)
		}
		var headers map[string]string
		if rawHeaders != "" {
			if err := json.Unmarshal([]byte(rawHeaders), &headers); err != nil {
				t.Fatalf("usecasetest.OutboxEvents: decode headers for %s: %v", id, err)
			}
		}
		out = append(out, OutboxEvent[E]{
			ID:              id,
			Type:            typ,
			Source:          env.Source,
			Subject:         env.Subject,
			CorrelationID:   env.CorrelationID,
			CausationID:     env.CausationID,
			DeduplicationID: env.DeduplicationID,
			MessageGroup:    env.MessageGroup,
			ClientCode:      env.ClientCode,
			Data:            data,
			RawData:         []byte(env.Data),
			Headers:         headers,
		})
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("usecasetest.OutboxEvents: iterate rows: %v", err)
	}
	return out
}

// AssertEmitted asserts that exactly one EVENT row of type typ exists in outbox_messages and
// returns it decoded into E.
func AssertEmitted[E any](t testing.TB, db *database.DB, typ event.Type) OutboxEvent[E] {
	t.Helper()
	events := OutboxEvents[E](t, db, typ)
	if len(events) != 1 {
		t.Fatalf("usecasetest.AssertEmitted: found %d %s event(s) in outbox_messages, want 1", len(events), typ)
	}
	return events[0]
}

// AssertNoneEmitted asserts that zero EVENT rows of type typ exist in outbox_messages.
func AssertNoneEmitted(t testing.TB, db *database.DB, typ event.Type) {
	t.Helper()
	events := OutboxEvents[map[string]any](t, db, typ)
	if len(events) != 0 {
		t.Fatalf("usecasetest.AssertNoneEmitted: found %d %s event(s) in outbox_messages, want 0", len(events), typ)
	}
}

// OutboxAuditLog is one decoded AUDIT_LOG row from outbox_messages.
type OutboxAuditLog struct {
	ID            string         `json:"-"`
	EntityType    string         `json:"entityType"`
	EntityID      string         `json:"entityId"`
	Operation     string         `json:"operation"`
	OperationData map[string]any `json:"operationData"`
	PrincipalID   string         `json:"principalId"`
	ClientCode    string         `json:"clientCode"`
	CorrelationID string         `json:"correlationId"`
}

// AuditLogs returns all AUDIT_LOG rows in outbox_messages, oldest first.
func AuditLogs(t testing.TB, db *database.DB) []OutboxAuditLog {
	t.Helper()
	rows, err := db.Pool().Query(t.Context(),
		`SELECT id, payload FROM outbox_messages WHERE type = 'AUDIT_LOG' ORDER BY created_at, id`)
	if err != nil {
		t.Fatalf("usecasetest.AuditLogs: query outbox_messages: %v", err)
	}
	defer rows.Close()

	var out []OutboxAuditLog
	for rows.Next() {
		var id, payload string
		if err := rows.Scan(&id, &payload); err != nil {
			t.Fatalf("usecasetest.AuditLogs: scan row: %v", err)
		}
		var entry OutboxAuditLog
		if err := json.Unmarshal([]byte(payload), &entry); err != nil {
			t.Fatalf("usecasetest.AuditLogs: decode audit log %s: %v", id, err)
		}
		entry.ID = id
		out = append(out, entry)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("usecasetest.AuditLogs: iterate rows: %v", err)
	}
	return out
}
