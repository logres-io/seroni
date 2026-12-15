package app

import (
	"slices"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"

	"example.com/sample/service/sampleitem"
)

// Role is a role and what it grants. It is written once: `sync` declares it to the platform (as
// sample-app:<name>), and the sign-in maps a person's roles to the permissions here, so the two
// cannot drift apart.
type Role struct {
	// Name is the name without the application's prefix.
	Name        string
	DisplayName string
	Description string
	Permissions []fw.Permission
}

// PlatformName is the role's name on the platform, which a person's sign-in carries.
func (r Role) PlatformName() string { return Application + ":" + r.Name }

// The roles. The administrator's role, admin, is the platform module's own (AdminDefinitions): it
// grants every section of the admin area.
var (
	// Viewer reads sample items.
	Viewer = Role{"viewer", "Viewer", "Reads the sample items.", []fw.Permission{sampleitem.Read}}
	// Editor opens and closes sample items.
	Editor = Role{"editor", "Editor", "Opens and closes sample items.", []fw.Permission{sampleitem.Read, sampleitem.Manage}}
)

// Roles is every role of the application's own.
var Roles = []Role{Viewer, Editor}

// DefineRoles declares the roles to the platform.
func DefineRoles(d *logres.Declared) {
	defs := d.Definitions("roles")
	for _, r := range Roles {
		perms := make([]string, len(r.Permissions))
		for i, p := range r.Permissions {
			perms[i] = p.String()
		}
		slices.Sort(perms)
		defs.Role(logres.NewRole(r.Name, perms...).WithDisplayName(r.DisplayName).WithDescription(r.Description))
	}
}

// RoleTable is the permissions each platform role grants, for the sign-in's permission mapping:
// the roles above, and admin with exactly the permissions of the admin sections registered (the
// ones AdminDefinitions gives the platform's admin role), never a wildcard.
func RoleTable(adm *admin.Declared) map[string][]string {
	out := map[string][]string{}
	for _, r := range Roles {
		for _, p := range r.Permissions {
			out[r.PlatformName()] = append(out[r.PlatformName()], p.String())
		}
	}
	for _, p := range admin.Permissions(adm.Sections()) {
		out[Application+":admin"] = append(out[Application+":admin"], p.String())
	}
	return out
}
