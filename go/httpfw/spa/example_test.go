package spa_test

import (
	"fmt"
	"testing/fstest"

	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/spa"
)

// New indexes the built single-page application (an fs.FS, usually embedded) once, at start-up.
// Mount it on a route table with Routes.SPA: it then answers the paths no route claims, and
// API paths stay normal 404s.
func ExampleNew() {
	dist := fstest.MapFS{
		"index.html":         {Data: []byte("<!doctype html><div id=app></div>")},
		"assets/app-1a2b.js": {Data: []byte("console.log('acme')")},
	}
	app, err := spa.New(dist, spa.Options{Prefix: "/", APIPrefixes: []string{"files"}})
	if err != nil {
		panic(err)
	}
	fmt.Println(app.HasIndex(), app.Files(), app.PrefixText())

	routes := httpfw.NewRoutes("web")
	routes.SPA(app)
	// Output: true 2 /
}

// A Content-Security-Policy is chosen per SPA. Strict is the default; it takes the hashes of the
// inline scripts the page needs. Baseline is the looser platform policy for pages that cannot run
// under Strict.
func ExampleStrict() {
	csp := spa.Strict("sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=")
	_ = spa.Options{CSP: csp}
	fmt.Println(len(csp.String()) > 0, len(spa.Baseline().String()) > 0)
	// Output: true true
}
