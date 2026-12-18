package flagsadmin_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/flags/flagsadmin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// Declare adds the flags section to the application's admin area at declaration time;
// Build, once flags.Build has run, binds its operations and returns the Service that
// server-rendered pages call directly.
func ExampleDeclare() {
	app := fw.New("shipping")
	web := httpfw.Declare(app)
	adm := admin.Declare(web, fw.MustApplicationCode("shipping"))
	section := flagsadmin.Declare(adm) // flagsadmin.OperatorsOnly() hides it from client admins

	build := func(routes *httpfw.Routes, f *flags.Flags) {
		svc := section.Build(routes, f)
		_ = svc
	}
	_ = build
}

// The three permissions of the section, per application: view, manage-client for unlocked
// CLIENT_MANAGED overrides of the caller's own client, and manage for operators.
func ExampleManage() {
	app := fw.MustApplicationCode("shipping")
	fmt.Println(flagsadmin.View(app))
	fmt.Println(flagsadmin.ManageClient(app))
	fmt.Println(flagsadmin.Manage(app))
	// Output:
	// shipping:admin:flags:view
	// shipping:admin:flags:manage-client
	// shipping:admin:flags:manage
}

// BoolValue and EnumValue build the value of a flag on the wire (a JSON boolean or string).
func ExampleBoolValue() {
	on, express := flagsadmin.BoolValue(true), flagsadmin.EnumValue("express")
	fmt.Println(on.Any(), express.Any(), on.IsZero())
	// Output: true express false
}

// A Service call enforces the same governance as the HTTP operations: here a client
// administrator turns a CLIENT_MANAGED flag on for their own client.
func ExampleService_SetClientOverride() {
	setOn := func(ctx context.Context, svc *flagsadmin.Service, cx fw.Context) error {
		v := flagsadmin.BoolValue(true)
		_, err := svc.SetClientOverride(ctx, cx, "shipping.new-label-printer", "acme",
			flagsadmin.ClientOverrideBody{Value: &v, SetValue: true})
		return err
	}
	_ = setOn
}

// Update changes operator-controlled properties: the kill switch, the global default, the rules.
func ExampleService_Update() {
	kill := func(ctx context.Context, svc *flagsadmin.Service, cx fw.Context) (flagsadmin.FlagItem, error) {
		killed := true
		return svc.Update(ctx, cx, "shipping.new-label-printer", flagsadmin.UpdateFlagBody{Killed: &killed})
	}
	_ = kill
}

// List returns what the caller may see; Get returns one flag. Simulate shows what a client would
// be served.
func ExampleService_List() {
	show := func(ctx context.Context, svc *flagsadmin.Service, cx fw.Context) error {
		items, err := svc.List(ctx, cx)
		if err != nil {
			return err
		}
		for _, it := range items {
			fmt.Println(it.Key, it.InCode, it.Killed)
		}
		res, err := svc.Simulate(cx, "shipping.new-label-printer", flagsadmin.SimulateBody{Client: "acme"})
		fmt.Println(res, err)
		return nil
	}
	_ = show
}

// Delete a client override, or delete a flag that code no longer declares (an orphan).
func ExampleService_DeleteOrphan() {
	clean := func(ctx context.Context, svc *flagsadmin.Service, cx fw.Context) error {
		if _, err := svc.DeleteClientOverride(ctx, cx, "shipping.default-carrier", "acme"); err != nil {
			return err
		}
		return svc.DeleteOrphan(ctx, cx, "shipping.retired-flag")
	}
	_ = clean
}
