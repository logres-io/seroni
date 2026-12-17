package admin_test

import (
	"fmt"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// Overview is the response of the shipping section's one operation.
type Overview struct {
	Open    int32 `json:"open"`
	Shipped int32 `json:"shipped"`
}

var (
	adminView = fw.MustPermission("shipping:admin:overview:view")

	// OverviewOp is GET /api/admin/shipping/overview.
	OverviewOp = httpfw.Get[Overview]("/api/admin/shipping/overview").
			ID("getAdminShippingOverview").Summary("Count shipments by status").Tag("admin").
			Permission(adminView).Build()
)

// ShippingSection is the section's navigation entry: an id, a title, the SPA route, the
// permission that shows it and the typed operations it serves.
func ShippingSection() admin.Section {
	return admin.NewSection("shipping", "Shipping overview", "/admin/shipping", adminView.String()).
		WithIcon("i-lucide-truck").
		WithDescription("How many shipments are open and shipped.").
		Serving(OverviewOp)
}

// Section registers one section; Problems reports everything wrong with the registry as a list,
// and Permissions lists what the application declares to the platform and grants through a role.
func ExampleNewSection() {
	s := ShippingSection()
	fmt.Println(s.Problems(), admin.Problems([]admin.Section{s}, fw.MustApplicationCode("shipping")))
	fmt.Println(admin.Permissions([]admin.Section{s}))
	// Output:
	// [] []
	// [shipping:admin:overview:view]
}

// Declare creates the admin registry at declaration time, next to the other operations; sections
// register themselves on it, and Build, in the build function, checks the whole registry and binds
// the skeleton's handlers (navigation, about, config). Config adds the config section, which
// never shows a secret.
func ExampleDeclare() {
	var (
		web *httpfw.Declared
		b   *fw.Boot
	)
	adm := admin.Declare(web, fw.MustApplicationCode("shipping"))
	adm.Config(admin.WithoutValues())
	adm.Section(ShippingSection())

	build := func() (*httpfw.Routes, error) { return adm.Build(b) }
	_ = build
	fmt.Println(admin.ConfigView(adm.Application()))
}

// PageOf cuts one cursor page out of a list sorted by key; NextCursor is the key of the last item
// and goes back in as the cursor of the next page. A limit is clamped to 1 to MaxLimit.
func ExamplePageOf() {
	ids := []string{"s-1", "s-2", "s-3"}
	id := func(s string) string { return s }
	first := admin.PageOf(ids, id, "", false, 2)
	fmt.Println(first.Items, *first.NextCursor)
	last := admin.PageOf(ids, id, *first.NextCursor, true, 2)
	fmt.Println(last.Items, last.NextCursor == nil)
	// Output:
	// [s-1 s-2] s-2
	// [s-3] true
}

// VisibleTo returns the sections a caller may use, which is what the navigation lists.
func ExampleVisibleTo() {
	var cx fw.Context // the request's context
	for _, s := range admin.VisibleTo([]admin.Section{ShippingSection()}, cx) {
		fmt.Println(s.Title)
	}
}

// Checks turns the framework's health report into the wire form of the admin health page.
func ExampleChecks() {
	var report fw.HealthReport
	checks := admin.Checks(report)
	fmt.Println(len(checks))
}
