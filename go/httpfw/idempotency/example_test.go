package idempotency_test

import (
	"net/http"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/idempotency"
)

// Declare adds the key table's migration at declaration time; New builds the middleware in the
// build function. A route that takes an Idempotency-Key header replays the first answer to a
// repeat of the same key instead of doing the work twice. Put Option on the unsafe routes that
// need it, such as placing an order.
func ExampleNew() {
	setup := func(app *fw.App, b *fw.Boot, db *database.DB) {
		declared := idempotency.Declare(app)
		keys := idempotency.New(b, declared, db,
			idempotency.Retention(48*time.Hour), idempotency.Wait(5*time.Second), idempotency.InFlightTimeout(time.Minute))

		rt := httpfw.NewRoutes("orders")
		rt.Handle("POST /orders", func(w http.ResponseWriter, _ *http.Request) error {
			httpfw.NoContent(w)
			return nil
		}, keys.Option())
	}
	_ = setup
}
