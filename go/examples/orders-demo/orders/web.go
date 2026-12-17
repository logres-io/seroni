package orders

import (
	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/mcp"
)

// Web is the orders domain on the web: its typed operations, its tools for agents and, when the
// application has an admin area, its admin section. The application declares it once with
// [DeclareWeb] and builds it once with [Web.Build], one line each, so the list of domains in the
// application's declare and build functions is the list of what it serves.
type Web struct {
	web   *httpfw.Declared
	admin bool
}

// DeclareWeb declares the orders API (for the OpenAPI document; it needs no configuration or
// database) and the orders operations an agent may use as tools.
func DeclareWeb(web *httpfw.Declared, agents *mcp.Declared) Web {
	DeclareAPI(web)
	DeclareTools(agents)
	return Web{web: web}
}

// DeclareAdmin adds the orders overview to the admin area.
func (w *Web) DeclareAdmin(adm *admin.Declared) {
	adm.Section(AdminSection(w.web))
	w.admin = true
}

// Build binds every operation the domain declared to a and adds the domain's route table to the
// server. An operation declared and not bound here is a start-up problem that names its group.
func (w Web) Build(a *API) {
	rt := httpfw.NewRoutes("orders")
	a.Bind(rt)
	if w.admin {
		a.BindAdmin(rt)
	}
	w.web.AddRoutes(rt)
}
