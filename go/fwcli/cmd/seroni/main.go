// Command seroni is the Seroni framework's tool: seroni new, seroni skills update, seroni version (package
// fwcli). Run it with
//
//	go run seroni.logres.io/go/fwcli/cmd/seroni@latest new ...
package main

import (
	"os"

	"seroni.logres.io/go/fwcli"
)

func main() {
	os.Exit(fwcli.Main(os.Args[1:], os.Stdout, os.Stderr))
}
