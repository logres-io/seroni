// Package pushtest reads what an application's tests pushed: the PUSH rows of the outbox, with
// their payload decoded (push contract sections 12 and 18). It is not a recording driver: a
// service's push is a PUSH row of its outbox, so run the test with the outbox migrations, push
// through the use case ([usecase.Push]) or [push.Pushes.Publish] as the application does, then read
// the rows the runner committed.
package pushtest

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"

	"seroni.logres.io/go/database"
)

// Payload is a PUSH row's payload, decoded: the topic, the type, the data (the JSON object as
// written), the client the push names by code (empty for the platform client) and the push id.
type Payload struct {
	Topic      string         `json:"topic"`
	Type       string         `json:"type"`
	Data       jsontext.Value `json:"data"`
	ClientCode string         `json:"clientCode"`
	PushID     string         `json:"pushId"`
}

// Row is a PUSH row of outbox_messages: its id (the push id), its message group (the topic unless
// the push chose another or none), its client_id column, the payload as written, and the payload
// decoded.
type Row struct {
	ID string
	// MessageGroup is the row's message group; HasMessageGroup is false for a push written with no
	// group (usecase.PushUngrouped), which the platform delivers in concurrent batches.
	MessageGroup    string
	HasMessageGroup bool
	ClientID        string
	Payload         string
	Push            Payload
}

// Written returns the PUSH rows of outbox_messages on db, in the order they were written.
func Written(ctx context.Context, db *database.DB) ([]Row, error) {
	rows, err := db.Pool().Query(ctx,
		"SELECT id, message_group, client_id, payload FROM outbox_messages WHERE type = 'PUSH' ORDER BY created_at, ctid")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Row
	for rows.Next() {
		var r Row
		var group, client *string
		if err := rows.Scan(&r.ID, &group, &client, &r.Payload); err != nil {
			return nil, err
		}
		if group != nil {
			r.MessageGroup, r.HasMessageGroup = *group, true
		}
		if client != nil {
			r.ClientID = *client
		}
		if err := json.Unmarshal([]byte(r.Payload), &r.Push); err != nil {
			return nil, fmt.Errorf("pushtest: the payload of PUSH row %s: %w", r.ID, err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
