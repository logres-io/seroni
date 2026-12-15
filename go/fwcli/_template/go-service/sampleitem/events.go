package sampleitem

import (
	"time"

	"seroni.logres.io/go/event"
)

// The event types the use cases write: {application}:{subdomain}:{aggregate}:{event}. They are
// declared to the platform in definitions.go, so another service can subscribe to them.
var (
	// OpenedType is written when a sample item is opened.
	OpenedType = event.MustType("sample-app:sample-domain:sample-item:opened")
	// ClosedType is written when a sample item is closed.
	ClosedType = event.MustType("sample-app:sample-domain:sample-item:closed")
	// FlaggedType is written when the review timer finds a sample item still open.
	FlaggedType = event.MustType("sample-app:sample-domain:sample-item:flagged")
)

// Opened is the data of OpenedType. The JSON fields are the event's data, which the platform
// stores and every subscriber receives: never put a secret or personal data in it.
type Opened struct {
	Meta     event.Metadata `json:"-"`
	ID       string         `json:"id"`
	Title    string         `json:"title"`
	ReviewAt time.Time      `json:"reviewAt"`
}

// Metadata returns the event's metadata.
func (e Opened) Metadata() event.Metadata { return e.Meta }

// Closed is the data of ClosedType.
type Closed struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

// Metadata returns the event's metadata.
func (e Closed) Metadata() event.Metadata { return e.Meta }

// Flagged is the data of FlaggedType.
type Flagged struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

// Metadata returns the event's metadata.
func (e Flagged) Metadata() event.Metadata { return e.Meta }
