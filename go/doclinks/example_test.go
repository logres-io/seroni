package doclinks_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/doclinks"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/partitions"
)

// Declare belongs in main, after the database module. ClientPrefix changes where a client's
// objects lie; a link's key must start with it.
func ExampleDeclare() {
	app := fw.New("billing")
	d := doclinks.Declare(app, doclinks.ClientPrefix(func(c fw.ClientID) string { return "tenants/" + c.String() + "/" }))
	_ = d
}

// Build wires the module after the database, the partition manager and the object stores. The
// table is partitioned, so Table is registered with the partition manager, and the route
// needs a rate limit.
func ExampleDeclared_Build() {
	var (
		d      *doclinks.Declared
		pd     *partitions.Declared
		dbs    *database.Databases
		db     *database.DB
		stores *objectstore.Stores
		limit  httpfw.Middleware // ratelimit.Middleware(limiter, ratelimit.ClientAddress())
		web    *httpfw.Declared
		api    *httpfw.Routes
	)
	build := func(ctx context.Context, b *fw.Boot) (*httpfw.Server, error) {
		parts, err := partitions.Build(ctx, b, pd, dbs, partitions.WithTable(doclinks.Table()))
		if err != nil {
			return nil, err
		}
		links, err := d.Build(ctx, b, db, parts, stores, doclinks.Options{
			Limit:       limit,
			RefusalPage: func(lang string) []byte { return doclinks.DefaultRefusalPage() },
		})
		if err != nil {
			return nil, err
		}
		return httpfw.NewServer(b, web, []*httpfw.Routes{api, links.Routes()})
	}
	_ = build
}

// New makes a link to one stored document for the client in the Context. The link's URL carries
// a secret and goes into the message that carries it, and nowhere else; Step is added to the plan
// of the use case that sends that message, so the row commits with the message. The use case
// itself is not shown here.
func ExampleLinks_New() {
	issue := func(links *doclinks.Links, cx fw.Context, invoiceID, key string) (string, error) {
		link, err := links.New(cx,
			doclinks.Document{Store: "invoices", Key: key, DownloadAs: "invoice-2026-11.pdf"},
			"invoice:"+invoiceID,
			doclinks.Expires(14*24*time.Hour),
			doclinks.MaxUses(25))
		if err != nil {
			return "", err
		}
		_ = link.Step() // goes into the plan of the use case
		fmt.Println(link, link.ID())
		return link.URL(), nil // into the mail's body
	}
	_ = issue
}

// Revoke is a plan step of the use case that withdraws a document: every link made under the
// reference (or one link, by id) answers the one refusal from then on.
func ExampleLinks_Revoke() {
	withdraw := func(links *doclinks.Links, cx fw.Context, invoiceID string) error {
		_, err := links.Revoke(cx, doclinks.ByReference("invoice:"+invoiceID))
		if err != nil {
			return err
		}
		_, err = links.Revoke(cx, doclinks.ByID("dl_0ABC"))
		return err
	}
	_ = withdraw
}

// Write stores a link's row in the transaction a framework helper handed the receiver's work
// (logres.Once), for a receiver that only notifies and runs no use case.
func ExampleLinks_Write() {
	notify := func(ctx context.Context, links *doclinks.Links, tx *database.Tx, link doclinks.Link) error {
		return links.Write(ctx, tx, link)
	}
	_ = notify
}

// A link or revocation the module refuses is an InvalidLinkError that names the field and a
// reason code, never the value.
func ExampleInvalidLinkError() {
	err := &doclinks.InvalidLinkError{Reason: doclinks.ReasonKeyOutsideClient, Field: "key"}
	fmt.Println(err)
	fmt.Println(doclinks.DefaultClientPrefix(fw.MustClientID("acme")))
	fmt.Println(doclinks.MinExpiry, doclinks.DefaultExpiry, doclinks.MaxExpiry, doclinks.MaxUsesLimit)
	// Output:
	// doclinks: the key is refused (KEY_OUTSIDE_CLIENT)
	// clients/acme/
	// 1h0m0s 720h0m0s 2160h0m0s 1000
}

// The refusal is one answer for every bad link: the same status, headers and page whatever the
// reason, so the answer tells a guesser nothing.
func ExampleRefusalHeaders() {
	fmt.Println(len(doclinks.RefusalHeaders()) > 0, len(doclinks.DefaultRefusalPage()) > 0)
	_ = doclinks.Migrations()
	// Output: true true
}
