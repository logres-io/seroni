package partitionsadmin_test

import (
	"fmt"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/partitions/partitionsadmin"
)

// Declare adds the operators-only partitions section to the admin area at declaration time;
// Build, after partitions.Build, binds its operations and returns the routes for the server.
func ExampleDeclare() {
	app := fw.New("telemetry")
	web := httpfw.Declare(app)
	adm := admin.Declare(web, fw.MustApplicationCode("telemetry"))
	pa := partitionsadmin.Declare(adm)

	var ps *partitions.Partitions
	routes, err := pa.Build(ps)
	_, _ = routes, err
}

// The section has two permissions, per application: view to read, manage for the two actions.
// Neither may be granted to a role that client administrators assign.
func ExampleView() {
	app := fw.MustApplicationCode("telemetry")
	fmt.Println(partitionsadmin.View(app))
	fmt.Println(partitionsadmin.Manage(app))
	fmt.Println(partitionsadmin.SectionID)
	// Output:
	// telemetry:admin:partitions:view
	// telemetry:admin:partitions:manage
	// partitions
}
