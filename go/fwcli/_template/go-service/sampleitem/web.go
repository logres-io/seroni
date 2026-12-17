package sampleitem

import (
	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/fwui/adminui"
)

// Web is the sample items on the web: the JSON operations, the pages and the admin section. The
// application declares it once with [DeclareWeb] and builds it once with [Web.Build], one line
// each, so the list of domains in the application's declare and build functions is the list of
// what it serves. A second domain is a second package with the same two functions and two more
// lines there.
type Web struct {
	web     *httpfw.Declared
	section admin.Section
}

// DeclareWeb declares the JSON operations (for the OpenAPI document; it needs no configuration or
// database) and the admin section.
func DeclareWeb(web *httpfw.Declared, adm *admin.Declared) Web {
	DeclareAPI(web)
	section := Section(web)
	adm.Section(section)
	return Web{web: web, section: section}
}

// WebDeps are what the domain's web side is built from.
type WebDeps struct {
	UseCases   *UseCases
	DB         *database.DB
	Store      Store
	UI         *fwui.Module
	AdminPages *adminui.Pages
}

// Build binds every operation the domain declared, registers its pages and adds its route tables
// to the server. An operation declared and not bound here is a start-up problem that names its
// group.
func (w Web) Build(x WebDeps) {
	api := httpfw.NewRoutes("sample-items")
	(&API{UseCases: x.UseCases, DB: x.DB, Store: x.Store}).Bind(api)
	pages := httpfw.NewRoutes("sample-items-pages")
	(&Pages{UI: x.UI, UseCases: x.UseCases, DB: x.DB, Store: x.Store}).Register(pages)
	own := httpfw.NewRoutes("sample-items-admin")
	(&Admin{DB: x.DB, Pages: x.AdminPages}).Bind(own, w.section)
	w.web.AddRoutes(api, pages, own)
}
