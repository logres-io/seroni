// Command sample-app is Sample Title, a service on the Seroni framework.
//
//	go run .           # serve, with .env and .env.local (go run . serve says the same)
//	go run . openapi   # the OpenAPI document (--out web/openapi.json), no database or configuration
//	go run . sync      # declare the definitions to the platform (sync --dry-run to preview)
package main

import (
	"context"
	"os"

	"example.com/sample/service/app"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "serve" {
		args = nil
	}
	a := app.NewApp()
	os.Exit(a.Launch(context.Background(), args, app.Build(app.Declare(a), app.Deps{})))
}
