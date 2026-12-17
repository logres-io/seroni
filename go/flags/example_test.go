package flags_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
)

type carrier string

const (
	carrierStandard carrier = "standard"
	carrierExpress  carrier = "express"
	carrierFreight  carrier = "freight"
)

// Flags are declared once, as package variables: a safe code default, who may change it and
// how long the flag is expected to live.
var (
	newLabelPrinter = flags.Bool("shipping.new-label-printer", false).
			Description("Print labels with the new printer service").
			Lifecycle(flags.LifecycleRelease).
			ReviewAfter("2027-06-01")
	defaultCarrier = flags.Enum("shipping.default-carrier", carrierStandard, carrierStandard, carrierExpress, carrierFreight).
			Description("Carrier used when an order names none").
			Lifecycle(flags.LifecyclePermanent).
			Governance(flags.GovernanceClientManaged).
			ExposeToClient()
)

// Bool declares a boolean flag with its code default.
func ExampleBool() {
	f := flags.Bool("shipping.new-label-printer", false).
		Description("Print labels with the new printer service").
		Lifecycle(flags.LifecycleRelease).
		Governance(flags.GovernanceOperatorsOnly).
		ReviewAfter("2027-06-01")
	fmt.Println(f.Key(), f.Default(), f.Definition().ValueType)
	// Output: shipping.new-label-printer false BOOL
}

// Enum declares a closed set of variants as typed constants; the default must be one of them.
func ExampleEnum() {
	f := flags.Enum("shipping.default-carrier", carrierStandard, carrierStandard, carrierExpress, carrierFreight).
		ExposeToClient()
	fmt.Println(f.Key(), f.Default(), f.Allowed())
	// Output: shipping.default-carrier standard [standard express freight]
}

// Declare belongs in main: it registers the flags module and validates the definitions.
func ExampleDeclare() {
	app := fw.New("shipping")
	d := flags.Declare(app, newLabelPrinter.Definition(), defaultCarrier.Definition())
	for _, def := range d.Definitions() {
		fmt.Println(def.Key)
	}
}

// Build makes the Flags evaluator in the application's build function. Without WithDriver the
// flags live in memory; a deployed service names a driver (flagsdb.Driver or flagsredis.Driver).
func ExampleBuild() {
	var d *flags.Declared
	build := func(ctx context.Context, b *fw.Boot) (*flags.Flags, error) {
		return flags.Build(ctx, b, d,
			flags.WithDriver(flags.Memory(flags.NewFake(b.Clock()))),
			flags.PollInterval(15*time.Second),
			flags.StaleThreshold(2*time.Minute),
			flags.OnBootError(flags.UseDefaultsAndRetry))
	}
	_ = build
}

// Enabled answers a boolean flag for the client in the Context, with no I/O: the evaluation is
// in memory against the current snapshot. NewFakeFlags is the test setup.
func ExampleFlags_Enabled() {
	f, fake := flags.NewFakeFlags(newLabelPrinter.Definition())
	acme, beta := fw.MustClientID("acme"), fw.MustClientID("beta")
	fake.SetBoolForClient(newLabelPrinter, acme, true)
	_ = f.Refresh(context.Background())
	fmt.Println(f.Enabled(fw.ContextFor(acme), newLabelPrinter), f.Enabled(fw.ContextFor(beta), newLabelPrinter))
	// Output: true false
}

// Variant reads an enum flag as its typed constant.
func ExampleVariant() {
	f, fake := flags.NewFakeFlags(defaultCarrier.Definition())
	acme := fw.MustClientID("acme")
	fake.SetEnumForClient(defaultCarrier.Definition(), acme, string(carrierExpress))
	_ = f.Refresh(context.Background())
	fmt.Println(flags.Variant(f, fw.ContextFor(acme), defaultCarrier))
	fmt.Println(flags.Variant(f, fw.ContextFor(fw.MustClientID("beta")), defaultCarrier))
	// Output:
	// express
	// standard
}

// EvalBool returns the value with the reason it was chosen, and the id of the rule that
// matched; useful in logs and in support tooling.
func ExampleFlags_EvalBool() {
	f, fake := flags.NewFakeFlags(newLabelPrinter.Definition())
	fake.Kill(newLabelPrinter.Key(), true)
	_ = f.Refresh(context.Background())
	res := f.EvalBool(flags.FromContext(fw.ContextFor(fw.MustClientID("acme"))), newLabelPrinter)
	fmt.Println(res.Value, res.Reason)
	// Output: false KILLED
}

// EvalEnum is EvalBool for an enum flag.
func ExampleEvalEnum() {
	f, _ := flags.NewFakeFlags(defaultCarrier.Definition())
	res := flags.EvalEnum(f, flags.EvalContext{Client: "acme"}, defaultCarrier)
	fmt.Println(res.Value, res.Reason)
	// Output: standard CODE_DEFAULT
}

// An EvalContext carries what rules can target: the client, principal, roles and attributes.
func ExampleEvalContext() {
	ec := flags.FromContext(fw.ContextFor(fw.MustClientID("acme"))).
		WithRoles("dispatcher").
		WithAttr("app.version", "2.4.0").
		WithAttrs(map[string]string{"device": "scanner"})
	fmt.Println(ec.Client, ec.Roles, ec.Attrs["app.version"], ec.Attrs["device"])
}

// EvaluateAny evaluates a Definition against a stored FlagState: here a rule that turns the flag
// on for clients whose client id has a given prefix.
func ExampleEvaluateAny() {
	def := newLabelPrinter.Definition()
	state := &flags.FlagState{
		Key:       def.Key,
		ValueType: flags.ValueBool,
		Rules: []flags.Rule{{
			ID:      "pilot",
			Clauses: []flags.Clause{{Attribute: "client", Op: flags.OpPrefix, Values: []string{"ac"}}},
			Value:   true,
		}},
	}
	res := flags.EvaluateAny(def, state, flags.EvalContext{Client: "acme"})
	fmt.Println(res.Value, res.Reason, res.RuleID)
	// Output: true GLOBAL_RULE pilot
}

// A Rule with a Rollout enables a percentage of clients deterministically; RolloutBucket is the
// bucket (0 to 99) a client falls in.
func ExampleRolloutBucket() {
	b := flags.RolloutBucket("salt", "shipping.new-label-printer", "acme")
	fmt.Println(b >= 0 && b < 100, b == flags.RolloutBucket("salt", "shipping.new-label-printer", "acme"))
	r := flags.Rollout{Percent: 25, BucketBy: "client"}
	fmt.Println(r.Validate())
	// Output:
	// true true
	// <nil>
}

// Key and enum-variant grammars are checked with the Is functions; the Parse functions accept
// the strings of an API or a stored record.
func ExampleIsValidKey() {
	fmt.Println(flags.IsValidKey("shipping.new-label-printer"), flags.IsValidKey("Shipping New"))
	fmt.Println(flags.IsValidEnumValue("express"), flags.IsValidEnumValue("-bad"))
	g, ok := flags.ParseGovernance("CLIENT_MANAGED")
	fmt.Println(g, ok)
	l, ok := flags.ParseLifecycle("KILL_SWITCH")
	fmt.Println(l, ok)
	op, ok := flags.ParseOp("semver_gte")
	fmt.Println(op, ok)
	vt, ok := flags.ParseValueType("ENUM")
	fmt.Println(vt, ok)
	// Output:
	// true false
	// true false
	// CLIENT_MANAGED true
	// KILL_SWITCH true
	// semver_gte true
	// ENUM true
}

// Definition.Validate and ValidateValue check a declaration and a candidate value.
func ExampleDefinition_ValidateValue() {
	def := defaultCarrier.Definition()
	fmt.Println(def.Validate(), def.ValidateValue("express"), def.ValidateValue("bicycle"))
	fmt.Println(def.DefaultAny(), def.OffValueAny())
	// Output:
	// <nil> true false
	// standard standard
}

// EvaluateClientExposed returns the flat map of ExposeToClient flags for one client, safe to
// send to a browser or a device at login.
func ExampleFlags_EvaluateClientExposed() {
	f, _ := flags.NewFakeFlags(newLabelPrinter.Definition(), defaultCarrier.Definition())
	snap := f.EvaluateClientExposed(flags.EvalContext{Client: "acme"})
	fmt.Println(snap.Flags)
	// Output: map[shipping.default-carrier:standard]
}

// Simulate evaluates any registered flag by key, as an admin "what would this client get" tool.
func ExampleFlags_Simulate() {
	f, _ := flags.NewFakeFlags(defaultCarrier.Definition())
	res, ok := f.Simulate("shipping.default-carrier", flags.EvalContext{Client: "acme"})
	fmt.Println(res.Value, ok)
	// Output: standard true
}

// New builds an evaluator over any SnapshotSource; the options carry the clock, logger, metrics
// registry and a manager for the admin section. Most services use Build instead.
func ExampleNew() {
	fake := flags.NewFake(fw.SystemClock())
	f, err := flags.New([]flags.Definition{newLabelPrinter.Definition()}, fake,
		flags.WithClock(fw.SystemClock()),
		flags.WithManager(fake),
		flags.WithDriverName("memory"),
		flags.WithPollInterval(time.Minute),
		flags.WithStaleThreshold(5*time.Minute))
	if err != nil {
		fmt.Println(err)
		return
	}
	_ = f.Refresh(context.Background())
	_, hasManager := f.Manager()
	def, found := f.Definition(newLabelPrinter.Key())
	fmt.Println(hasManager, found, def.Key, len(f.Definitions()), f.HealthCheck(context.Background()))
	// Output: true true shipping.new-label-printer 1 <nil>
}

// Start runs the refresh loop in the background; Stop ends it. Build does this for a service.
func ExampleFlags_Start() {
	f, _ := flags.NewFakeFlags(newLabelPrinter.Definition())
	ctx := context.Background()
	f.Start(ctx)
	defer func() { _ = f.Stop(ctx) }()
	fmt.Println(f.Revision(), f.SnapshotAgeSeconds() >= -1)
}

// The Fake changes flags in tests: Kill is the master kill switch, SetBool the global default.
func ExampleFake() {
	f, fake := flags.NewFakeFlags(newLabelPrinter.Definition())
	fake.SetBool(newLabelPrinter, true)
	_ = f.Refresh(context.Background())
	cx := fw.ContextFor(fw.MustClientID("acme"))
	fmt.Println(f.Enabled(cx, newLabelPrinter))
	fake.Kill(newLabelPrinter.Key(), true)
	_ = f.Refresh(context.Background())
	fmt.Println(f.Enabled(cx, newLabelPrinter))
	// Output:
	// true
	// false
}

// The Manager changes flags the way an operator does: the kill switch, a global default, a
// client override that can be locked.
func ExampleManager() {
	f, fake := flags.NewFakeFlags(defaultCarrier.Definition())
	ctx := context.Background()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	var m flags.Manager = fake
	locked := true
	if _, err := m.SetClientOverride(ctx, cx, defaultCarrier.Key(), "acme", flags.ClientOverrideInput{
		ClientIdentifier: "acme", Value: "freight", SetValue: true, Locked: &locked,
	}); err != nil {
		fmt.Println(err)
		return
	}
	_ = f.Refresh(ctx)
	fmt.Println(flags.Variant(f, cx, defaultCarrier))
	// Output: freight
}

// Memory is the in-process driver for tests and single-process development.
func ExampleMemory() {
	fake := flags.NewFake(nil)
	_ = flags.WithDriver(flags.Memory(fake)) // the option Build takes
	_, err := fake.GetFlag(context.Background(), "no.such.flag")
	fmt.Println(err)
	// Output: flags: flag not found
}
