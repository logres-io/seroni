package objectstoretest_test

import (
	"net/http"
	"testing"

	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/objectstoretest"
)

// Run is the object stores contract suite: a driver's own tests call it with a harness that
// returns a store of the driver under test.
func ExampleRun() {
	var t *testing.T // inside a Test function
	var newStore func(t *testing.T) objectstore.Store
	objectstoretest.Run(t, objectstoretest.Harness{
		New:         newStore,
		Limit:       64 << 10,
		StreamLimit: objectstoretest.RequiredStreamLimit,
		Client:      http.DefaultClient,
	})
}
