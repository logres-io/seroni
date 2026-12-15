package auth_test

import (
	"slices"
	"testing"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/fw"
)

type stubRole struct {
	name  string
	perms []string
}

func (r stubRole) RoleName() string          { return r.name }
func (r stubRole) RolePermissions() []string { return r.perms }

func TestByRoleDefinitionsPrefixesAndDeduplicates(t *testing.T) {
	t.Parallel()
	app := fw.MustApplicationCode("orders")
	roles := []stubRole{
		{name: "clerk", perms: []string{"orders:order:read", "orders:order:create"}},
		{name: "orders:supervisor", perms: []string{"orders:order:read", "orders:order:cancel"}},
	}
	mapper := auth.ByRoleDefinitions(app, roles...)

	// Mutating the input slice after construction must not affect the mapper.
	roles[0].perms[0] = "mutated"

	got := mapper(auth.Principal{
		Roles: []string{"orders:clerk", "orders:supervisor", "other:admin"},
	})
	want := []string{"orders:order:read", "orders:order:create", "orders:order:cancel"}
	if !slices.Equal(got, want) {
		t.Fatalf("permissions = %v, want %v", got, want)
	}
}
