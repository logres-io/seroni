// Command fw is the FlowCatalyst framework's tool: fw new, fw skills update, fw version (package
// fwcli). Run it with
//
//	go run tarva.logres.io/go/fwcli/cmd/tarva@latest new ...
package main

import (
	"os"

	"tarva.logres.io/go/fwcli"
)

func main() {
	os.Exit(fwcli.Main(os.Args[1:], os.Stdout, os.Stderr))
}
