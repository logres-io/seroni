package main

import (
	"context"
	"fmt"
	"html"
	"io"
	"net/http"

	"github.com/a-h/templ"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ui/fwui/adminui"
	"seroni.logres.io/go/ui/fwui/examples/orders-demo-templ/internal/orders"
)

// application is the demo's application code: its admin permissions are orders:admin:{section}:{action}.
const application = "orders"

// ordersAdmin is the demo's own admin section, listed beside the framework's pages.
var ordersAdmin = admin.NewSection("orders", "Orders", admin.PathPrefix+"/orders", application+":admin:orders:view").
	WithIcon("i-lucide-list").WithDescription("How many orders the demo holds, by status.")

// declareAdmin declares the admin skeleton (about and the configuration page) and the demo's own
// section. The platform's sections (event types, roles, users, activity) need the platform module
// and a service account, which the demo does not have, so their pages are not served here.
func declareAdmin(web *httpfw.Declared) *admin.Declared {
	adm := admin.Declare(web, fw.MustApplicationCode(application))
	adm.Config()
	adm.Section(ordersAdmin)
	return adm
}

// demoAdministrator is the demo's ContextResolver. The demo has no sign-in: every request is one
// administrator of client "demo" holding every admin permission of the application. It exists so
// the admin pages can be seen locally; a real application resolves the Context from its sign-in
// (the auth module), and the demo runs only with APP_ENV=local.
type demoAdministrator struct{}

func (demoAdministrator) Resolve(*http.Request) (fw.Context, error) {
	return fw.ContextFor(fw.MustClientID("demo")).
		WithPrincipal(fw.MustPrincipalID("usr_demo")).
		WithPermissions(fw.MustPermission(application + ":admin:*:*")), nil
}

// adminRoutes are the demo's own admin page, drawn in the admin shell by the pages.
func adminRoutes(pages *adminui.Pages, store *orders.Store) *httpfw.Routes {
	rt := httpfw.NewRoutes("orders-admin")
	rt.HandleContext("GET "+ordersAdmin.Path, func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
		return pages.Page(w, r, cx, ordersAdmin.ID, "Orders", orderCounts(store))
	})
	return rt
}

// orderCounts is the demo section's content: one line per status.
func orderCounts(store *orders.Store) templ.Component {
	return templ.ComponentFunc(func(_ context.Context, w io.Writer) error {
		if _, err := io.WriteString(w, `<ul id="orders-admin-counts" class="flex flex-col gap-1 text-sm">`); err != nil {
			return err
		}
		for _, status := range orders.Statuses {
			n := store.List("", status, "", false, 1, 1).Total
			if _, err := fmt.Fprintf(w, `<li><span class="font-medium">%s</span>: %d</li>`, html.EscapeString(status), n); err != nil {
				return err
			}
		}
		_, err := io.WriteString(w, `</ul>`)
		return err
	})
}
