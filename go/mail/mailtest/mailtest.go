// Package mailtest reads what an application's tests sent as mail: the MAIL rows of the outbox,
// with their batch items decoded (mail contract sections 4 and 5). It is not a recording driver
// (the contract has none): run the test with mail.driver=platform and the outbox migrations, send
// through the use case or mail.Mails.Send as the application does, then read the rows the runner
// committed. With mail.driver=log nothing is written, so there is nothing to read.
package mailtest

import (
	"context"
	"encoding/json/v2"
	"fmt"

	"seroni.logres.io/go/database"
)

// Address is a recipient as the item holds it.
type Address struct {
	Address string `json:"address"`
	Name    string `json:"name,omitempty"`
}

// Item is a MAIL row's batch item, decoded. ExpiresAt is the instant as written (Java's
// Instant.toString), "" when the message has none.
type Item struct {
	ID             string    `json:"id"`
	Type           string    `json:"type"`
	To             []Address `json:"to"`
	Cc             []Address `json:"cc,omitempty"`
	Bcc            []Address `json:"bcc,omitempty"`
	Sender         string    `json:"sender,omitempty"`
	ReplyTo        string    `json:"replyTo,omitempty"`
	Subject        string    `json:"subject"`
	Text           string    `json:"text,omitempty"`
	HTML           string    `json:"html,omitempty"`
	Reference      string    `json:"reference,omitempty"`
	CorrelationID  string    `json:"correlationId"`
	ClientCode     string    `json:"clientCode,omitempty"`
	IdempotencyKey string    `json:"idempotencyKey,omitempty"`
	ExpiresAt      string    `json:"expiresAt,omitempty"`
}

// Row is a MAIL row of outbox_messages: its id (the message id), its client_id column, the payload
// as written, and the item decoded from it.
type Row struct {
	ID       string
	ClientID string
	Payload  string
	Item     Item
}

// Written returns the MAIL rows of outbox_messages on db, in the order they were written.
func Written(ctx context.Context, db *database.DB) ([]Row, error) {
	rows, err := db.Pool().Query(ctx,
		"SELECT id, client_id, payload FROM outbox_messages WHERE type = 'MAIL' ORDER BY created_at, id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Row
	for rows.Next() {
		var r Row
		var client *string
		if err := rows.Scan(&r.ID, &client, &r.Payload); err != nil {
			return nil, err
		}
		if client != nil {
			r.ClientID = *client
		}
		if err := json.Unmarshal([]byte(r.Payload), &r.Item); err != nil {
			return nil, fmt.Errorf("mailtest: the payload of MAIL row %s: %w", r.ID, err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
