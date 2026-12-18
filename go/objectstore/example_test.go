package objectstore_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/s3store"
)

// memoryStore starts an application in the test environment and returns its default object
// store, an in-process one. A service gets its stores from Build in its build function.
func memoryStore(opts ...objectstore.Option) (objectstore.Store, func()) {
	dir, _ := os.MkdirTemp("", "objectstore-example")
	app := fw.New("shipping", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}),
		fw.WithConfigDir(dir), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	d := objectstore.Declare(app)
	var store objectstore.Store
	run, err := app.Start(context.Background(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		all, err := objectstore.Build(ctx, b, d, objectstore.WithStore("scratch", objectstore.Memory(opts...)))
		if err != nil {
			return nil, err
		}
		store, err = all.RequireDefault()
		return nil, err
	})
	if err != nil {
		panic(err)
	}
	if store == nil {
		panic("objectstore: the application did not build a Store")
	}
	return store, func() { _ = run.Shutdown(); _ = os.RemoveAll(dir) }
}

// Declare belongs in main. Which stores exist is code, given to Build.
func ExampleDeclare() {
	app := fw.New("shipping")
	d := objectstore.Declare(app)
	_ = d
}

// Build names the stores: S3 for deployment, a folder for a laptop, each by name.
func ExampleBuild() {
	var d *objectstore.Declared
	build := func(ctx context.Context, b *fw.Boot) (*objectstore.Stores, error) {
		return objectstore.Build(ctx, b, d,
			objectstore.WithStore("archive", s3store.Bucket("acme-archive", s3store.Prefix("labels"))),
			objectstore.WithStore("scratch", objectstore.Folder("/var/tmp/shipping")), // local and test only
			objectstore.DefaultStore("archive"))
	}
	_ = build
}

// Stores are looked up by name, or the default is used.
func ExampleStores() {
	lookup := func(all *objectstore.Stores) { // from Build
		archive, ok := all.Default()
		scratch, err := all.Get("scratch")
		fmt.Println(all.Names(), archive != nil, ok, scratch != nil, err)
		_, err = all.RequireDefault()
		_ = err
		_ = all.Close() // Build registers this to run at shutdown
	}
	_ = lookup
}

// Put, Get and Delete keep whole values by key; Get reports false when there is none.
func ExampleStore() {
	store, stop := memoryStore(objectstore.MaxBytes(1 << 20))
	defer stop()
	ctx := context.Background()

	_ = store.Put(ctx, "labels/2026-10-21/ord-1001.pdf", []byte("%PDF-1.7 ..."))
	data, found, _ := store.Get(ctx, "labels/2026-10-21/ord-1001.pdf")
	fmt.Println(store.Name(), found, len(data))
	_ = store.Delete(ctx, "labels/2026-10-21/ord-1001.pdf")
	_, found, _ = store.Get(ctx, "labels/2026-10-21/ord-1001.pdf")
	fmt.Println(found)
	// Output:
	// scratch true 12
	// false
}

// PutObject and GetObject carry the content type with the value.
func ExampleObject() {
	store, stop := memoryStore()
	defer stop()
	ctx := context.Background()
	_ = store.PutObject(ctx, "labels/ord-1001.png", objectstore.Object{Content: []byte{0x89, 'P', 'N', 'G'}, ContentType: "image/png"})
	obj, _, _ := store.GetObject(ctx, "labels/ord-1001.png")
	fmt.Println(obj.ContentType, len(obj.Content), objectstore.ContentTypeOrDefault(""))
	// Output: image/png 4 application/octet-stream
}

// Write stores what a reader yields without holding it in memory; Open reads it back the same way.
func ExampleWrite() {
	store, stop := memoryStore()
	defer stop()
	ctx := context.Background()
	body := strings.NewReader("order,qty\n1001,4\n")
	err := objectstore.Write(ctx, store, "exports/orders.csv", body,
		objectstore.WriteOptions{ContentType: "text/csv", Size: int64(body.Len())})
	fmt.Println(err)

	s, found, _ := objectstore.Open(ctx, store, "exports/orders.csv")
	defer func() { _ = s.Body.Close() }()
	text, _ := io.ReadAll(s.Body)
	fmt.Println(found, s.Size, s.ContentType, strings.Count(string(text), "\n"))
	// Output:
	// <nil>
	// true 17 text/csv 2
}

// List pages through keys under a prefix; pass a page's Next as After to read on.
func ExampleList() {
	store, stop := memoryStore()
	defer stop()
	ctx := context.Background()
	for _, k := range []string{"labels/a.pdf", "labels/b.pdf", "labels/c.pdf", "invoices/x.pdf"} {
		_ = store.Put(ctx, k, []byte("x"))
	}
	opts := objectstore.ListOptions{Prefix: "labels/", Limit: 2}
	for {
		page, err := objectstore.List(ctx, store, opts)
		if err != nil {
			fmt.Println(err)
			return
		}
		for _, e := range page.Entries {
			fmt.Println(e.Key, e.Size)
		}
		if page.Next == "" {
			break
		}
		opts.After = page.Next
	}
	// Output:
	// labels/a.pdf 1
	// labels/b.pdf 1
	// labels/c.pdf 1
}

// A multipart upload sends a large value in parts, which a client can send straight to the
// store with PartURL; here the application writes the parts itself.
func ExampleStartUpload() {
	store, stop := memoryStore(objectstore.MaxStreamBytes(64 << 20))
	defer stop()
	ctx := context.Background()

	up, err := objectstore.StartUpload(ctx, store, "exports/big.bin", objectstore.UploadOptions{ContentType: "application/zip"})
	if err != nil {
		fmt.Println(err)
		return
	}
	// Every part but the last is at least objectstore.MinPartBytes.
	first := bytes.Repeat([]byte("a"), int(objectstore.MinPartBytes))
	p1, _ := objectstore.WritePart(ctx, store, up, 1, bytes.NewReader(first), int64(len(first)))
	p2, _ := objectstore.WritePart(ctx, store, up, 2, strings.NewReader("tail"), 4)
	size, err := objectstore.CompleteUpload(ctx, store, up, []objectstore.Part{p1, p2})
	fmt.Println(size == objectstore.MinPartBytes+4, err)

	other, _ := objectstore.StartUpload(ctx, store, "exports/abandoned.bin", objectstore.UploadOptions{})
	fmt.Println(objectstore.AbortUpload(ctx, store, other))
	n, err := objectstore.AbortUploadsBefore(ctx, store, time.Now().Add(time.Hour))
	fmt.Println(n, err)
	// Output:
	// true <nil>
	// <nil>
	// 0 <nil>
}

// ReadURL gives a client time-limited access to one value without passing it through the
// application. The memory and folder stores need object-stores.signed-urls.public-base-url
// set; the S3 store always can.
func ExampleReadURL() {
	share := func(ctx context.Context, store objectstore.Store) (string, error) {
		u, err := objectstore.ReadURL(ctx, store, "labels/ord-1001.pdf", objectstore.ReadURLOptions{
			Expires:    10 * time.Minute,
			DownloadAs: "label-1001.pdf",
		})
		if errors.Is(err, objectstore.ErrUnsupported) {
			return "", err
		}
		return u.URL, err
	}
	_ = share
}

// WriteURL lets a client upload one value of an exact size and content type straight to the store.
func ExampleWriteURL() {
	offer := func(ctx context.Context, store objectstore.Store) (objectstore.SignedURL, error) {
		return objectstore.WriteURL(ctx, store, "uploads/pod-1001.jpg", objectstore.WriteURLOptions{
			ContentType: "image/jpeg",
			Size:        250_000,
			Expires:     objectstore.DefaultURLExpiry,
		})
	}
	_ = offer
}

// PartURL is WriteURL for one part of a multipart upload; the client reports each part's ETag
// back for CompleteUpload.
func ExamplePartURL() {
	offer := func(ctx context.Context, store objectstore.Store, up objectstore.Upload) (objectstore.SignedURL, error) {
		return objectstore.PartURL(ctx, store, up, 1, objectstore.PartURLOptions{Size: objectstore.MinPartBytes})
	}
	_ = offer
}

// A SignedURL is a credential and prints as redacted, so it does not reach a log by accident.
func ExampleSignedURL() {
	u := objectstore.SignedURL{Method: "GET", URL: "https://files.example.com/object-stores/archive?sig=abc"}
	fmt.Println(u)
	// Output: [signed url]
}

// The Check functions are what drivers use to validate input; an application can use them to
// refuse a bad key before it reaches the store.
func ExampleCheckKey() {
	fmt.Println(objectstore.CheckKey("labels/2026-10-21/ord-1001.pdf"))
	fmt.Println(errors.Is(objectstore.CheckKey("../etc/passwd"), objectstore.ErrInvalidArgument))
	fmt.Println(objectstore.CheckPrefix("labels/"), objectstore.CheckContentType("image/png"),
		objectstore.CheckDownloadName("label.pdf"))
	fmt.Println(objectstore.CheckSize(10, 5) != nil, objectstore.CheckStreamSize(10, 100), objectstore.BareETag(`"abc"`))
	// Output:
	// <nil>
	// true
	// <nil> <nil> <nil>
	// true <nil> abc
}

// A request to the signed routes is checked with VerifySignedRequest; objectroutes does this for
// the application.
func ExampleStores_VerifySignedRequest() {
	check := func(all *objectstore.Stores, method, store, rawQuery string) error {
		req, err := all.VerifySignedRequest(method, store, rawQuery)
		switch {
		case errors.Is(err, objectstore.ErrSignedURLExpired):
			return errors.New("the link has expired")
		case err != nil:
			return err
		}
		fmt.Println(req.Method, req.Key, req.Size)
		return nil
	}
	_ = check
}

// The Memory factory and the options for a driver: MaxBytes limits a whole value,
// MaxStreamBytes a streamed one.
func ExampleMemory() {
	_ = objectstore.WithStore("scratch", objectstore.Memory(
		objectstore.MaxBytes(8<<20), objectstore.MaxStreamBytes(1<<30)))
	_ = objectstore.WithStore("local", objectstore.Folder("/var/tmp/shipping", objectstore.MaxBytes(8<<20)))
}
