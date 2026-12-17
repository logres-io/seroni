package tickets

import (
	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/httpfw"
)

// Web is the tickets domain on the web: its typed operations and its admin section. The
// application declares it once with [DeclareWeb] and builds it once with [Web.Build], one line
// each, so the list of domains in the application's declare and build functions is the list of
// what it serves.
type Web struct{ web *httpfw.Declared }

// DeclareWeb declares the tickets API (for the OpenAPI document; it needs no configuration or
// database) and the tickets admin section.
func DeclareWeb(web *httpfw.Declared, adm *admin.Declared) Web {
	DeclareAPI(web)
	adm.Section(AdminSection())
	return Web{web: web}
}

// Build binds every operation the domain declared to a and adds the domain's route table to the
// server. An operation declared and not bound here is a start-up problem that names its group.
func (w Web) Build(a *API) error {
	rt := httpfw.NewRoutes("tickets")
	if err := a.Bind(rt); err != nil {
		return err
	}
	a.BindAdmin(rt)
	w.web.AddRoutes(rt)
	return nil
}
