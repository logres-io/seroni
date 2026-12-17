package clientsettings_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/clientsettings"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// Settings are declared once, as package variables, with a typed default and an optional rule.
var (
	LabelFormat = clientsettings.MustSetting("shipping.label-format", "A6")
	MaxParcels  = clientsettings.MustSetting("shipping.max-parcels", 20).
			MustWithRule(func(n int) string {
			if n < 1 || n > 200 {
				return "must be between 1 and 200"
			}
			return ""
		})
)

// Declare adds the fw_client_settings migration to the application, after the database module.
func ExampleDeclare() {
	app := fw.New("shipping")
	_ = database.Declare(app)
	_ = clientsettings.Declare(app)
}

// NewSetting declares a setting and returns the error; MustSetting is for a package-level variable
// (as above). The key is the setting's identity in the database.
func ExampleNewSetting() {
	s, err := clientsettings.NewSetting("shipping.label-format", "A6")
	fmt.Println(s.Key(), s.Default(), err)
	_, err = clientsettings.NewSetting("Not A Key", "x")
	fmt.Println(err != nil)
	// Output:
	// shipping.label-format A6 <nil>
	// true
}

// A rule is "" for an acceptable value, else a message safe to show a person; Check runs it alone
// (in a use case's validation) and WithRule attaches one without panicking.
func ExampleSetting_Check() {
	fmt.Printf("%q %q\n", MaxParcels.Check(50), MaxParcels.Check(500))
	s, err := clientsettings.NewSetting("shipping.max-parcels", 20)
	if err == nil {
		s, err = s.WithRule(func(n int) string { return "" })
	}
	fmt.Println(s.Key(), err)
	// Output:
	// "" "must be between 1 and 200"
	// shipping.max-parcels <nil>
}

// Settings is one client's aggregate. With and Without return changed copies; Get reads a value
// with the default when the client has none, and IsSet says whether the client set one.
func ExampleSettings() {
	acme := fw.MustClientID("acme")
	s := clientsettings.Empty(acme)
	fmt.Println(s.ID(), s.Client(), clientsettings.IsSet(s, LabelFormat))

	s, err := clientsettings.With(s, LabelFormat, "A4")
	if err != nil {
		fmt.Println(err)
		return
	}
	format, _ := clientsettings.Get(s, LabelFormat)
	fmt.Println(format, clientsettings.IsSet(s, LabelFormat), len(s.Values()))

	s = clientsettings.Without(s, LabelFormat)
	format, _ = clientsettings.Get(s, LabelFormat)
	fmt.Println(format)
	// Output:
	// acme acme false
	// A4 true 1
	// A6
}

// With runs the setting's rule; a refusal is an error naming the key.
func ExampleWith() {
	_, err := clientsettings.With(clientsettings.Empty(fw.MustClientID("acme")), MaxParcels, 500)
	fmt.Println(err)
	// Output: client setting shipping.max-parcels: must be between 1 and 200
}

// Read returns a client's value straight from the database, with no cache; an application that
// reads on a hot path caches it itself.
func ExampleRead() {
	labelFormat := func(ctx context.Context, db *database.DB, cx fw.Context) (string, error) {
		store := clientsettings.NewStore(db)
		return clientsettings.Read(ctx, store, cx.Client(), LabelFormat)
	}
	_ = labelFormat
}

// Repository.ForClient loads a client's current settings for a change, and Step is the plan
// step that saves the changed ones. Writing is an ordinary use case; this shows the pieces only.
func ExampleRepository_ForClient() {
	change := func(ctx context.Context, db *database.DB, cx fw.Context) error {
		var repo clientsettings.Repository
		cur, err := repo.ForClient(ctx, db, cx.Client())
		if err != nil {
			return err
		}
		changed, err := clientsettings.With(cur.Settings(), LabelFormat, "A4")
		if err != nil {
			return err
		}
		_ = cur.Version() // 0 when the client has no row yet
		_ = repo.Step(cx, cur, changed)
		return nil
	}
	_ = change
}
