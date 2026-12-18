package usecase_test

import (
	"fmt"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// NewFresh wraps a new aggregate for the Context's client; Insert stores it at version 1. There
// is no way to make a Fresh for another client.
func ExampleNewFresh() {
	cx := acmeAdmin()
	fresh := usecase.NewFresh(cx, Shipment{ID: "shp_1", Destination: "Rotterdam"})
	fmt.Println(fresh.Get().ID, fresh.Client())
	// Output: shp_1 acme
}

// LoadedFrom is for repositories: it returns an aggregate with its row's client and version, which
// Update and Delete write back against. Loaded.With returns the changed aggregate with the same
// client and version.
func ExampleLoadedFrom() {
	loaded := usecase.LoadedFrom(fw.MustClientID("acme"), 3, Shipment{ID: "shp_1"})
	changed := loaded.With(Shipment{ID: "shp_1", Dispatched: true})
	fmt.Println(changed.Get().Dispatched, changed.Version(), changed.Client())
	// Output: true 3 acme
}

// RequireVersion guards a human-driven edit: the caller sends the version it read, and the write
// is refused with CONFLICT / STALE_AGGREGATE when the record has moved on. Loaded.RequireVersion
// does the same for an aggregate already loaded; a nil expected version checks nothing.
func ExampleRequireVersion() {
	read := int64(2)
	err := usecase.RequireVersion(&read, true, 3)
	e, ok := usecase.AsError(err)
	if !ok {
		return
	}
	fmt.Println(e.Code(), e.Details())

	loaded := usecase.LoadedFrom(fw.MustClientID("acme"), 3, Shipment{ID: "shp_1"})
	fmt.Println(loaded.RequireVersion(3), loaded.RequireOptionalVersion(nil))
	// Output:
	// STALE_AGGREGATE map[current:3 expected:2]
	// <nil> <nil>
}

// Aggregate is satisfied by any type that names itself for the audit row.
func ExampleEntity() {
	var a usecase.Aggregate = Shipment{ID: "shp_1"}
	fmt.Printf("%+v\n", a.AuditEntity())
	// Output: {Type:Shipment ID:shp_1}
}
