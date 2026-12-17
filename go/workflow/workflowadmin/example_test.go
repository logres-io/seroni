package workflowadmin_test

import (
	"fmt"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowadmin"
)

// Declare adds the standard "workflows" admin section (/admin/workflows and the typed operations under
// /api/admin/workflows) to the admin registry, in main; Build binds it to the engine in the build
// function and returns the routes to give to the HTTP server.
func ExampleDeclare() {
	app := fw.MustApplicationCode("acme")
	declare := func(web *httpfw.Declared) *workflowadmin.Declared {
		adm := admin.Declare(web, app)
		return workflowadmin.Declare(web, adm, app)
	}
	build := func(d *workflowadmin.Declared, wf *workflow.Workflows) *httpfw.Routes {
		return d.Build(wf)
	}
	_, _ = declare, build
}

// View, InspectPayload, Retry, Cancel and Signal name the permissions the section checks. Grant them
// to the roles of the people who run workflows; payload inspection and manual signals are separate
// permissions on purpose.
func ExampleView() {
	app := fw.MustApplicationCode("acme")
	fmt.Println(workflowadmin.View(app))
	fmt.Println(workflowadmin.InspectPayload(app))
	fmt.Println(workflowadmin.Retry(app))
	fmt.Println(workflowadmin.Cancel(app))
	fmt.Println(workflowadmin.Signal(app))
	// Output:
	// acme:admin:workflows:view
	// acme:admin:workflows:inspect-payload
	// acme:admin:workflows:retry
	// acme:admin:workflows:cancel
	// acme:admin:workflows:signal
}
