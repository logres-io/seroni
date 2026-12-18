package mailtest_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/mail/mailtest"
)

// Written reads the MAIL rows a test sent, with the batch items decoded. Run the test with the
// platform driver and the outbox migrations, send through a use case as the application does,
// then read what the runner committed.
func ExampleWritten() {
	check := func(ctx context.Context, db *database.DB) error {
		rows, err := mailtest.Written(ctx, db)
		if err != nil {
			return err
		}
		for _, r := range rows {
			to := r.Item.To // []mailtest.Address
			fmt.Println(r.ID, r.ClientID, r.Item.Type, to[0].Address, r.Item.Subject, r.Item.Reference)
		}
		return nil
	}
	_ = check
}
