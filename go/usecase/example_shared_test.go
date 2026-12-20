package usecase_test

import (
	"context"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// The declarations the use-case examples share: a Shipment aggregate, its event types, and an
// in-memory store that implements usecase.Repository so the runnable examples need no database.

var (
	shipmentBooked     = event.MustType("acme:logistics:shipment:booked")
	shipmentDispatched = event.MustType("acme:logistics:shipment:dispatched")
	shipmentCancelled  = event.MustType("acme:logistics:shipment:cancelled")
)

// Shipment is an aggregate: it only has to name itself for the audit row.
type Shipment struct {
	ID          string
	Destination string
	Dispatched  bool
}

// AuditEntity names the aggregate for the audit row.
func (s Shipment) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Shipment", ID: s.ID} }

// ShipmentStore is what use cases load and write shipments with.
type ShipmentStore = usecase.Repository[Shipment, string]

// ShipmentBooked is an event: its JSON fields are the data, its Metadata is never serialized.
type ShipmentBooked struct {
	Meta        event.Metadata `json:"-"`
	ShipmentID  string         `json:"shipmentId"`
	Destination string         `json:"destination"`
}

// Metadata returns the event's metadata.
func (e ShipmentBooked) Metadata() event.Metadata { return e.Meta }

// ShipmentDispatched is an event.
type ShipmentDispatched struct {
	Meta       event.Metadata `json:"-"`
	ShipmentID string         `json:"shipmentId"`
}

// Metadata returns the event's metadata.
func (e ShipmentDispatched) Metadata() event.Metadata { return e.Meta }

// ShipmentCancelled is an event.
type ShipmentCancelled struct {
	Meta       event.Metadata `json:"-"`
	ShipmentID string         `json:"shipmentId"`
}

// Metadata returns the event's metadata.
func (e ShipmentCancelled) Metadata() event.Metadata { return e.Meta }

// meta stands in for an *event.Factory (which stamps a generated id and the clock's time) so the
// runnable examples print the same text every run.
func meta(cx fw.Context, t event.Type, shipmentID string) event.Metadata {
	return event.New(cx, event.Fields{
		EventID: "evt_0001", Type: t, SubjectID: shipmentID,
		Time: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
	})
}

// memStore is an in-memory ShipmentStore for the runnable examples.
type memStore struct {
	rows map[string]usecase.Loaded[Shipment]
}

func newMemStore(existing ...Shipment) *memStore {
	s := &memStore{rows: map[string]usecase.Loaded[Shipment]{}}
	for _, sh := range existing {
		s.rows[sh.ID] = usecase.LoadedFrom(fw.MustClientID("acme"), 1, sh)
	}
	return s
}

func (s *memStore) Find(_ context.Context, _ database.Conn, client fw.ClientID, id string) (usecase.Loaded[Shipment], bool, error) {
	l, ok := s.rows[id]
	if !ok || l.Client() != client {
		return usecase.Loaded[Shipment]{}, false, nil
	}
	return l, true, nil
}

func (s *memStore) Insert(_ context.Context, _ *database.Tx, client fw.ClientID, a Shipment) error {
	s.rows[a.ID] = usecase.LoadedFrom(client, 1, a)
	return nil
}

func (s *memStore) Update(_ context.Context, _ *database.Tx, client fw.ClientID, a Shipment, v usecase.VersionCheck) (int64, error) {
	l, ok := s.rows[a.ID]
	if !ok || l.Client() != client || l.Version() != v.Expected {
		return 0, nil
	}
	s.rows[a.ID] = usecase.LoadedFrom(client, v.Next, a)
	return 1, nil
}

func (s *memStore) Delete(_ context.Context, _ *database.Tx, client fw.ClientID, a Shipment, v usecase.VersionCheck) (int64, error) {
	l, ok := s.rows[a.ID]
	if !ok || l.Client() != client || l.Version() != v.Expected {
		return 0, nil
	}
	delete(s.rows, a.ID)
	return 1, nil
}

// acmeAdmin is a caller of client acme holding the shipment permissions.
func acmeAdmin() fw.Context {
	return fw.ContextFor(fw.MustClientID("acme")).
		WithPermissions(fw.MustPermission("logistics:shipments:write"))
}
