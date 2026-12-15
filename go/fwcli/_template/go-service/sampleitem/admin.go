package sampleitem

import (
	"context"
	"net/http"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ui/fwui/adminui"
)

// StatusCount is the sample items of one status, and how many of them are flagged.
type StatusCount struct {
	Status  Status `json:"status"`
	Total   int64  `json:"total"`
	Flagged int64  `json:"flagged"`
}

// Overview is the client's sample items counted by status.
type Overview struct {
	Statuses []StatusCount `json:"statuses"`
}

// OverviewOp is GET /api/admin/sample-items/overview, the operation of the section.
var OverviewOp = httpfw.Get[Overview]("/api/admin/sample-items/overview").
	ID("getAdminSampleItemsOverview").Summary("Count the client's sample items by status").Tag("admin").
	Permission(AdminView).Build()

// Section is the sample items' section of the admin area, listed beside the framework's sections
// to a viewer who holds AdminView.
func Section(web *httpfw.Declared) admin.Section {
	httpfw.NameType[Overview](web, "SampleItemsOverview")
	httpfw.NameType[StatusCount](web, "SampleItemStatusCount")
	return admin.NewSection("sample-items", "Sample items", admin.PathPrefix+"/sample-items", AdminView.String()).
		WithIcon("i-lucide-list").
		WithDescription("How many sample items the client has, by status.").
		Serving(OverviewOp)
}

// Admin serves the section: its operation and its page, drawn in the admin shell.
type Admin struct {
	DB    *database.DB
	Pages *adminui.Pages
}

// Bind binds the operation and the page. The page refuses a viewer without AdminView, as the
// operation does.
func (a *Admin) Bind(rt *httpfw.Routes, section admin.Section) {
	rt.Bind(httpfw.Handle(OverviewOp, func(ctx context.Context, cx fw.Context, _ httpfw.In[httpfw.NoBody]) (Overview, error) {
		return a.overview(ctx, cx)
	}))
	rt.HandleContext("GET "+section.Path, func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
		o, err := a.overview(r.Context(), cx)
		if err != nil {
			return err
		}
		return a.Pages.Page(w, r, cx, section.ID, "Sample items", overviewPanel(o))
	})
}

func (a *Admin) overview(ctx context.Context, cx fw.Context) (Overview, error) {
	counts, err := Counts(ctx, a.DB, cx.Client())
	if err != nil {
		return Overview{}, err
	}
	out := Overview{Statuses: make([]StatusCount, 0, len(counts))}
	for _, c := range counts {
		out.Statuses = append(out.Statuses, StatusCount(c))
	}
	return out, nil
}
