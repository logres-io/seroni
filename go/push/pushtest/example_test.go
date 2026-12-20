package pushtest_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/push/pushtest"
)

// Written reads the PUSH rows a test pushed, with the payload decoded. Run the test with the
// outbox migrations, push through a use case or Pushes.Publish as the application does, then read
// what the runner committed.
func ExampleWritten() {
	check := func(ctx context.Context, db *database.DB) error {
		rows, err := pushtest.Written(ctx, db)
		if err != nil {
			return err
		}
		for _, r := range rows {
			fmt.Println(r.ID, r.MessageGroup, r.HasMessageGroup, r.ClientID, r.Push.Topic, r.Push.Type, string(r.Push.Data), r.Push.ClientCode)
		}
		return nil
	}
	_ = check
}
