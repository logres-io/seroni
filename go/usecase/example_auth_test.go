package usecase_test

import (
	"fmt"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// Require is the usual Authorize: it grants when the Context holds the permission and returns an
// AUTHORIZATION error (HTTP 403, code PERMISSION_REQUIRED) otherwise. A held permission may use
// '*' for a segment.
func ExampleRequire() {
	write := fw.MustPermission("logistics:shipments:write")
	acme := fw.MustClientID("acme")

	allowed := fw.ContextFor(acme).WithPermissions(fw.MustPermission("logistics:*:write"))
	if _, err := usecase.Require(allowed, write); err == nil {
		fmt.Println("granted")
	}

	_, err := usecase.Require(fw.ContextFor(acme), write)
	e, ok := usecase.AsError(err)
	if !ok {
		return
	}
	fmt.Println(e.Kind(), e.Code(), e.Message())
	// Output:
	// granted
	// AUTHORIZATION PERMISSION_REQUIRED The permission logistics:shipments:write is required.
}

// Public declares an operation deliberately open to every caller. It is a choice made in code and
// easy to find in review; the zero Grant is a refusal, so forgetting to decide never grants.
func ExamplePublic() {
	grant := usecase.Public()
	fmt.Println(grant != usecase.Grant{})
	// Output: true
}

// RequireService grants only a service principal (a scheduled job, a provider webhook's
// fw.ServiceContextFor). A service carries no permissions, so Require cannot express this, and a
// user holding every permission is still refused.
func ExampleRequireService() {
	acme := fw.MustClientID("acme")

	service := fw.ServiceContextFor(acme, fw.MustPrincipalID("svc_carrier_webhook"))
	if _, err := usecase.RequireService(service); err == nil {
		fmt.Println("service granted")
	}

	user := fw.ContextFor(acme).WithPrincipal(fw.MustPrincipalID("usr_ann")).
		WithPermissions(fw.MustPermission("*:*:*"))
	_, err := usecase.RequireService(user)
	e, ok := usecase.AsError(err)
	if !ok {
		return
	}
	fmt.Println(e.Code(), e.Status())
	// Output:
	// service granted
	// SERVICE_REQUIRED 403
}
