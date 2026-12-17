package platformadmin_test

import (
	"fmt"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/platformadmin"
)

// DeclareCatalog, DeclareUsers and DeclareActivity add the admin sections that show what the platform
// knows about the application (its event types and roles, its users and invitations, its events and
// dispatch jobs). Declare them in main, on the admin registry; Build binds them, in the build function,
// to the platform client and returns the routes for the HTTP server. Every call is made with the
// application's service account, after the signed-in user's admin permission was checked.
func ExampleBuild() {
	var catalog *platformadmin.Catalog
	var users *platformadmin.Users
	var activity *platformadmin.Activity
	declare := func(web *httpfw.Declared, app fw.ApplicationCode) {
		adm := admin.Declare(web, app)
		catalog = platformadmin.DeclareCatalog(adm)
		users = platformadmin.DeclareUsers(adm)
		activity = platformadmin.DeclareActivity(adm)
	}
	build := func(b *fw.Boot, fc *logres.Platform) (*httpfw.Routes, error) {
		return platformadmin.Build(b, fc.Client(), catalog, users, activity)
	}
	_, _ = declare, build
}

// EventTypesView, RolesView, UsersView, UsersInvite, UsersResend, UsersRevoke and ActivityView name
// the permissions the sections check. Grant them to the roles of the people who administer the
// application.
func ExampleUsersInvite() {
	app := fw.MustApplicationCode("acme")
	fmt.Println(platformadmin.EventTypesView(app))
	fmt.Println(platformadmin.RolesView(app))
	fmt.Println(platformadmin.UsersView(app))
	fmt.Println(platformadmin.UsersInvite(app))
	fmt.Println(platformadmin.UsersResend(app))
	fmt.Println(platformadmin.UsersRevoke(app))
	fmt.Println(platformadmin.ActivityView(app))
	// Output:
	// acme:admin:event-types:view
	// acme:admin:roles:view
	// acme:admin:users:view
	// acme:admin:users:invite
	// acme:admin:users:resend
	// acme:admin:users:revoke
	// acme:admin:activity:view
}

// InviteResult and ResendResult print without the invite link, which is a credential: log them freely,
// but show the link to the person who asked for it once and store it nowhere.
func ExampleInviteResult_String() {
	link := "https://app.acme.example/invite/abc123"
	r := platformadmin.InviteResult{ID: "usr_1", InvitationSent: true, InviteLink: &link}
	fmt.Println(r)
	// Output: InviteResult[id=usr_1, invitationSent=true, inviteLink=withheld]
}
