package metering

import (
	"context"

	"seroni.logres.io/go/database"
)

// LogPass runs one pass of the log driver, for the tests.
func (m *Meters) LogPass(ctx context.Context, db *database.DB) error { return m.logPass(ctx, db) }

// RefusalsPass runs one pass of the refusals loop, for the tests, and returns how many rows it
// counted.
func (m *Meters) RefusalsPass(ctx context.Context, db *database.DB) (int, error) {
	return m.refusalsPass(ctx, db)
}
