package usecasetest_test

import (
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/usecase/usecasetest"
)

// Parcel is an aggregate the application's repository stores.
type Parcel struct{ ID, Destination string }

// AuditEntity names the aggregate for the audit row.
func (p Parcel) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Parcel", ID: p.ID} }

// ParcelRegistered is the event the use case emits.
type ParcelRegistered struct {
	Meta        event.Metadata `json:"-"`
	ParcelID    string         `json:"parcelId"`
	Destination string         `json:"destination"`
}

// Metadata returns the event's metadata.
func (e ParcelRegistered) Metadata() event.Metadata { return e.Meta }

// RegisterParcel is the command.
type RegisterParcel struct {
	usecase.NoAuditData
	Destination string
}

var parcelRegistered = event.MustType("acme:logistics:parcel:registered")

// Repository runs the repository contract against an application's repository, one subtest per
// rule: Insert stores version 1 under the client, Find filters by client, and Update and Delete
// match id, client and version, so a stale write affects 0 rows. The runner relies on these rules;
// a repository that ignores the version silently loses updates, which only a test like this finds.
// Call it from a Test function with a database holding the repository's tables.
func ExampleRepository() {
	checkParcelRepository := func(t *testing.T, db *database.DB, repo usecase.Repository[Parcel, string] /* the application's, with explicit SQL */) {
		n := 0
		usecasetest.Repository(t, usecasetest.Harness[Parcel, string]{
			Repo: repo,
			DB:   db,
			New: func() (Parcel, string) { // each call a different aggregate and id
				n++
				id := "prc_" + string(rune('a'+n))
				return Parcel{ID: id, Destination: "Rotterdam"}, id
			},
			Change: func(p Parcel) Parcel { p.Destination = "Antwerp"; return p },
			Equal:  func(a, b Parcel) bool { return a == b },
		})
	}
	_ = checkParcelRepository
}

// AssertEmitted asserts that a use case run wrote exactly one event of the type to the outbox,
// decoded into the event's own struct so the test reads its fields. The event row also carries
// the envelope: client code, subject, message group, correlation id and headers.
func ExampleAssertEmitted() {
	checkRegister := func(t *testing.T, db *database.DB, register *usecase.Defined[RegisterParcel, ParcelRegistered]) {
		cx := fw.ContextFor(fw.MustClientID("acme"))
		if _, err := register.Run(t.Context(), cx, RegisterParcel{Destination: "Rotterdam"}); err != nil {
			t.Fatal(err)
		}

		got := usecasetest.AssertEmitted[ParcelRegistered](t, db, parcelRegistered)
		if got.Data.Destination != "Rotterdam" || got.ClientCode != "acme" {
			t.Fatalf("event = %+v", got)
		}
	}
	_ = checkRegister
}

// OutboxEvents returns every event of a type, oldest first, for a test of a use case that emits
// several. A row of another type is skipped.
func ExampleOutboxEvents() {
	checkTwoParcels := func(t *testing.T, db *database.DB) {
		events := usecasetest.OutboxEvents[ParcelRegistered](t, db, parcelRegistered)
		if len(events) != 2 {
			t.Fatalf("registered %d parcels, want 2", len(events))
		}
		_ = events[0].Data.ParcelID
	}
	_ = checkTwoParcels
}

// AssertNoneEmitted asserts that a refused or no-change run wrote no event of the type: a failed
// use case commits nothing.
func ExampleAssertNoneEmitted() {
	checkRefused := func(t *testing.T, db *database.DB, register *usecase.Defined[RegisterParcel, ParcelRegistered]) {
		_, err := register.Run(t.Context(), fw.ContextFor(fw.MustClientID("acme")), RegisterParcel{})
		if e, ok := usecase.AsError(err); !ok || e.Kind() != usecase.KindValidation {
			t.Fatalf("err = %v, want a VALIDATION error", err)
		}
		usecasetest.AssertNoneEmitted(t, db, parcelRegistered)
	}
	_ = checkRefused
}

// AuditLogs returns the audit rows the runner wrote, oldest first: the operation is the name the
// use case was defined under, and the entity is the plan's first aggregate step.
func ExampleAuditLogs() {
	checkAudit := func(t *testing.T, db *database.DB) {
		logs := usecasetest.AuditLogs(t, db)
		if len(logs) != 1 || logs[0].Operation != "register-parcel" || logs[0].EntityType != "Parcel" {
			t.Fatalf("audit logs = %+v", logs)
		}
	}
	_ = checkAudit
}

// Begin starts a READ COMMITTED transaction and returns the handle Defined.RunJoined takes, for a
// test that plays the caller owning the transaction (production code gets it from
// flowcatalyst.Once). The test ends it with tx.Conn().Commit or Rollback.
func ExampleBegin() {
	checkJoined := func(t *testing.T, db *database.DB, register *usecase.Defined[RegisterParcel, ParcelRegistered]) {
		tx, err := usecasetest.Begin(t.Context(), db)
		if err != nil {
			t.Fatal(err)
		}
		defer usecasetest.Rollback(t.Context(), tx) //nolint:errcheck // a rolled-back test transaction
		cx := fw.ContextFor(fw.MustClientID("acme"))
		if _, err := register.RunJoined(t.Context(), cx, RegisterParcel{Destination: "Rotterdam"}, tx); err != nil {
			t.Fatal(err)
		}
	}
	_ = checkJoined
}
