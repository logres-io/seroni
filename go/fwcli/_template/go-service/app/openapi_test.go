package app_test

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"seroni.logres.io/go/fwtest"

	"example.com/sample/service/app"
)

// The committed OpenAPI document is the one the declarations produce. When this fails after a
// deliberate change, regenerate it: make generate (or go run . openapi --out web/openapi.json).
func TestTheOpenAPIDocumentIsCommitted(t *testing.T) {
	a := app.NewApp()
	got := fwtest.OpenAPI(t, app.Declare(a).Web())
	want, err := os.ReadFile(filepath.Join("..", "web", "openapi.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(bytes.TrimSpace(got), bytes.TrimSpace(want)) {
		t.Error("web/openapi.json is stale: run make generate")
	}
}
