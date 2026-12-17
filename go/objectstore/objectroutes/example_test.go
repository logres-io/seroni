package objectroutes_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/objectroutes"
)

// New returns the two routes that serve the signed URLs of the memory and folder stores; mount
// them next to the application's own routes. The signature in the URL is the only credential.
func ExampleNew() {
	var (
		web *httpfw.Declared
		d   *objectstore.Declared
		api *httpfw.Routes
	)
	build := func(ctx context.Context, b *fw.Boot) (*httpfw.Server, error) {
		stores, err := objectstore.Build(ctx, b, d,
			objectstore.WithStore("uploads", objectstore.Folder("/var/tmp/shipping-uploads")))
		if err != nil {
			return nil, err
		}
		return httpfw.NewServer(b, web, []*httpfw.Routes{api, objectroutes.New(stores)})
	}
	_ = build
}

// The routes answer a refused URL with a stable code, which a client can tell apart.
func ExampleCodeInvalid() {
	fmt.Println(objectroutes.CodeInvalid, objectroutes.CodeExpired)
	// Output: SIGNED_URL_INVALID SIGNED_URL_EXPIRED
}
