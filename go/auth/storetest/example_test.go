package storetest_test

import (
	"testing"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/storetest"
	"seroni.logres.io/go/fwtest"
)

// Run is the contract every session store must satisfy; a store's own test calls it with a
// factory that makes a fresh store on the given test clock.
func ExampleRun() {
	var t *testing.T // the test's *testing.T
	storetest.Run(t, func(t *testing.T, clock *fwtest.Clock) auth.Store {
		var store auth.Store // build the store under test on clock
		return store
	})
}
