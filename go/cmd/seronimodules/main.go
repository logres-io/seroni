// Command seronimodules checks the module boundaries of an application: which module may import which,
// and which module owns which table. Go's compiler stops at the package (and at internal/); this is the
// level above it, where one application holds several modules (docs/go/design.md section 1.7a).
//
//	go run seroni.logres.io/go/cmd/seronimodules check      # fails on a finding the baseline does not hold
//	go run seroni.logres.io/go/cmd/seronimodules baseline   # drops the findings that are fixed
//	go run seroni.logres.io/go/cmd/seronimodules exports    # exported names nothing outside their package uses
//	go run seroni.logres.io/go/cmd/seronimodules init       # writes modules.yaml from the code as it is
//
// It reads modules.yaml in the application's module directory (-dir, by default the current one) and
// needs no database. It is a command of its own beside seronivet because go vet shows an analyzer one
// package at a time, and a table's owner, a finished baseline and an unused export are facts of the
// whole application.
package main

import (
	"context"
	"os"

	"seroni.logres.io/go/cmd/seronimodules/boundaries"
)

func main() {
	os.Exit(boundaries.Main(context.Background(), os.Args[1:], os.Stdout, os.Stderr))
}
