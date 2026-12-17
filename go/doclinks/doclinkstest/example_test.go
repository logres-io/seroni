package doclinkstest_test

import (
	"context"
	"fmt"
	"net/http"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/doclinks/doclinkstest"
)

// A test makes links through its use case, as the application does, then takes the link out of
// the rendered body (Find), visits it in process (Visit) and checks the answer.
func ExampleVisit() {
	check := func(ctx context.Context, routes http.Handler, mailBody string) error {
		links := doclinkstest.Find(mailBody)
		if len(links) != 1 {
			return fmt.Errorf("want one link, got %d", len(links))
		}
		answer := doclinkstest.Visit(ctx, routes, links[0])
		fmt.Println(answer.Status, answer.Location != "") // 303 and the store's read URL

		bad := doclinkstest.Visit(ctx, routes, "/document-links/dl_0000000000000?k=wrong")
		fmt.Println(doclinkstest.Refused(bad), doclinkstest.Alike(bad, bad))
		return nil
	}
	_ = check
}

// Records reads the committed rows (there is no secret in them) to assert on expiry, uses and
// revocation; VisitWith adds a method or headers; RefusedWith is Refused for an application's
// own refusal page.
func ExampleRecords() {
	check := func(ctx context.Context, db *database.DB, routes http.Handler) error {
		rows, err := doclinkstest.Records(ctx, db)
		if err != nil {
			return err
		}
		for _, r := range rows {
			fmt.Println(r.ID, r.Store, r.Key, r.Uses, r.MaxUses, r.RevokedAt.IsZero())
		}
		a := doclinkstest.VisitWith(ctx, routes, http.MethodGet, "/document-links/dl_x?k=y",
			http.Header{"Accept-Language": {"en"}})
		fmt.Println(doclinkstest.RefusedWith(a, []byte("<p>This link is no longer available</p>")))
		return nil
	}
	_ = check
}
