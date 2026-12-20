package usecase_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// BookAndDispatch books a shipment and dispatches it in one atomic operation.
type BookAndDispatch struct {
	ShipmentID  string
	Destination string
}

// AuditData lists the fields recorded in the audit row.
func (c BookAndDispatch) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("destination", c.Destination)}
}

// BookAndDispatchUseCase is a composite: its Execute plans two smaller use cases and merges
// their plans, so everything commits in one transaction. It owns the coarse Authorize; the
// sub-operations are planned with the outer command's Authorized proof.
type BookAndDispatchUseCase struct {
	usecase.NoValidation[BookAndDispatch]
	Book     BookShipmentUseCase
	Dispatch DispatchNowUseCase
}

// Authorize is the one authorization of the whole command.
func (BookAndDispatchUseCase) Authorize(_ context.Context, cx fw.Context, _ BookAndDispatch) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("logistics:shipments:write"))
}

// Execute plans each sub-operation with PlanOf and merges them. The first plan's event is the
// result; Plan.Event inspects a planned event before the next one is planned.
func (u BookAndDispatchUseCase) Execute(ctx context.Context, cx fw.Context, cmd usecase.Authorized[BookAndDispatch], db database.Conn) (*usecase.Plan[ShipmentBooked], error) {
	c := cmd.Command()

	// The composite command has the booking's fields, so the sub-command is a conversion.
	book, err := usecase.PlanOf(ctx, cx, cmd, db, u.Book, BookShipment(c))
	if err != nil {
		return nil, err
	}
	booked, _ := book.Event()

	dispatch, err := usecase.PlanOf(ctx, cx, cmd, db, u.Dispatch, DispatchNow{ShipmentID: booked.ShipmentID})
	if err != nil {
		return nil, err
	}
	return book.Merge(dispatch), nil
}

// PlanOf plans a use case without a runner or a transaction, using the outer command's
// Authorized proof (a nil or zero proof fails closed). Combined with Plan.Merge it lets a composite
// command commit several use cases atomically: every write, event and audit row from the
// merged plans goes in the one transaction the runner opens for the composite.
func ExamplePlanOf() {
	uc := BookAndDispatchUseCase{Book: BookShipmentUseCase{Shipments: newMemStore()}}

	plan, err := usecase.PlanAuthorizedOf(context.Background(), acmeAdmin(), nil, uc,
		BookAndDispatch{ShipmentID: "shp_1", Destination: "Rotterdam"})
	if err != nil {
		fmt.Println(err)
		return
	}
	booked, _ := plan.Event()
	fmt.Println("result event:", booked.Metadata().Type())
	// Output: result event: acme:logistics:shipment:booked
}

// Merge combines plans in order: all writes, events and jobs of the others follow the receiver's,
// and the receiver's first event stays the result. Plans of different event types merge, because
// the others are taken as usecase.AnyPlan. Neither input is modified.
func ExamplePlan_Merge() {
	cx := acmeAdmin()
	booked := usecase.NewPlan(ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"})
	dispatched := usecase.NewPlan(ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"})

	merged := booked.Merge(dispatched, usecase.NoChange[ShipmentCancelled]())
	ev, _ := merged.Event()
	fmt.Println(ev.Metadata().Type())
	// Output: acme:logistics:shipment:booked
}

// PlanAuthorizedOf runs all of a use case's planning phases, its own Authorize included, with no
// runner and no database connection: Validate, Authorize, Execute. It is how a unit test checks a
// use case's rules, and how a caller composes a sub-operation that must also pass its own
// authorization.
func ExamplePlanAuthorizedOf() {
	uc := BookShipmentUseCase{Shipments: newMemStore()}

	nobody := fw.ContextFor(fw.MustClientID("acme")) // holds no permission
	_, err := usecase.PlanAuthorizedOf(context.Background(), nobody, nil, uc, BookShipment{ShipmentID: "shp_1", Destination: "Rotterdam"})
	fmt.Println(err)
	// Output: AUTHORIZATION PERMISSION_REQUIRED: The permission logistics:shipments:write is required.
}

// PlanLoadedAuthorizedOf is PlanAuthorizedOf for a loaded use case: Validate, Authorize, Load,
// AuthorizeLoaded and Execute, here against an in-memory store.
func ExamplePlanLoadedAuthorizedOf() {
	store := newMemStore(Shipment{ID: "shp_1", Destination: "Rotterdam", Dispatched: true})
	uc := DispatchShipmentUseCase{Shipments: store}

	_, err := usecase.PlanLoadedAuthorizedOf(context.Background(), acmeAdmin(), nil, uc, DispatchShipment{ShipmentID: "shp_1"})
	fmt.Println(err)
	// Output: BUSINESS_RULE ALREADY_DISPATCHED: The shipment has already been dispatched.
}

// ExpediteShipment dispatches a stored shipment and pushes a notice, in one transaction.
type ExpediteShipment struct {
	usecase.NoAuditData
	ShipmentID string
}

// ExpediteShipmentUseCase is a composite over a loaded use case.
type ExpediteShipmentUseCase struct {
	usecase.NoValidation[ExpediteShipment]
	Dispatch DispatchShipmentUseCase
}

// Authorize is the one authorization of the whole command.
func (ExpediteShipmentUseCase) Authorize(_ context.Context, cx fw.Context, _ ExpediteShipment) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("logistics:shipments:write"))
}

// Execute plans the loaded use case with PlanLoadedOf (Load, AuthorizeLoaded, Execute) and adds a push.
func (u ExpediteShipmentUseCase) Execute(ctx context.Context, cx fw.Context, cmd usecase.Authorized[ExpediteShipment], db database.Conn) (*usecase.Plan[ShipmentDispatched], error) {
	id := cmd.Command().ShipmentID
	plan, err := usecase.PlanLoadedOf(ctx, cx, cmd, db, u.Dispatch, DispatchShipment{ShipmentID: id})
	if err != nil {
		return nil, err
	}
	notice, err := usecase.NewPush("acme:shipments:"+id, "shipment.dispatched", map[string]any{"shipmentId": id})
	if err != nil {
		return nil, usecase.Internal(usecase.MustErrorCode("BAD_PUSH")).WithCause(err)
	}
	return plan.Push(notice), nil
}

// PlanLoadedOf is PlanOf for a loaded use case, inside a composite's Execute: the outer command's
// proof stands in for Authorize, and Load, AuthorizeLoaded and Execute of the sub-operation run.
func ExamplePlanLoadedOf() {
	store := newMemStore(Shipment{ID: "shp_1", Destination: "Rotterdam"})
	uc := ExpediteShipmentUseCase{Dispatch: DispatchShipmentUseCase{Shipments: store}}

	plan, err := usecase.PlanAuthorizedOf(context.Background(), acmeAdmin(), nil, uc, ExpediteShipment{ShipmentID: "shp_1"})
	if err != nil {
		fmt.Println(err)
		return
	}
	ev, _ := plan.Event()
	fmt.Println(ev.ShipmentID)
	// Output: shp_1
}

// Defined.Plan plans an already-defined use case from inside a composite's Execute, with the outer
// command's Authorized proof and the connection the composite's Execute was handed, so the inner
// use case reads where the outer one does. It opens no transaction; merge the plan into the
// composite's own.
func ExampleDefined_Plan() {
	var dispatch *usecase.Defined[DispatchNow, ShipmentDispatched] // from usecase.Define at boot

	_ = func(ctx context.Context, cx fw.Context, outer usecase.Authorized[BookAndDispatch], db database.Conn) (*usecase.Plan[ShipmentDispatched], error) {
		return dispatch.Plan(ctx, cx, outer, db, DispatchNow{ShipmentID: outer.Command().ShipmentID})
	}
}

// Defined.PlanAuthorized also runs the defined use case's own Authorize, for a composite whose
// sub-operation must be authorized separately from the outer command.
func ExampleDefined_PlanAuthorized() {
	var dispatch *usecase.Defined[DispatchNow, ShipmentDispatched]

	_ = func(ctx context.Context, cx fw.Context, db database.Conn, id string) (*usecase.Plan[ShipmentDispatched], error) {
		return dispatch.PlanAuthorized(ctx, cx, db, DispatchNow{ShipmentID: id})
	}
}

// Run runs a use case directly, naming it at the call, when it is not defined once at boot: the
// same as Define followed by Defined.Run, with the same optional conflict policy.
func ExampleRun() {
	var r *usecase.Runner
	done, err := usecase.Run(context.Background(), r, acmeAdmin(), usecase.MustName("dispatch-now"),
		DispatchNowUseCase{}, DispatchNow{ShipmentID: "shp_1"})
	if err != nil {
		fmt.Println(err)
		return
	}
	ev, _ := done.Event()
	fmt.Println(ev.ShipmentID)
}

// RunLoaded is Run for a loaded use case.
func ExampleRunLoaded() {
	var (
		r         *usecase.Runner
		shipments ShipmentStore
	)
	_, err := usecase.RunLoaded(context.Background(), r, acmeAdmin(), usecase.MustName("dispatch-shipment"),
		DispatchShipmentUseCase{Shipments: shipments}, DispatchShipment{ShipmentID: "shp_1"})
	fmt.Println(err)
}

// RunJoined runs a use case inside a transaction the caller owns (a framework helper such as
// flowcatalyst.Once hands it the *database.Tx): the writes, events and audit row go on that
// connection under a savepoint and commit or roll back with the caller's transaction. A conflict
// rolls back to the savepoint only, so the caller's earlier work survives.
func ExampleRunJoined() {
	var (
		r  *usecase.Runner
		tx *database.Tx // handed to the callback by the framework helper
	)
	_, err := usecase.RunJoined(context.Background(), r, acmeAdmin(), usecase.MustName("dispatch-now"),
		DispatchNowUseCase{}, DispatchNow{ShipmentID: "shp_1"}, tx)
	fmt.Println(err)
}

// RunLoadedJoined is RunJoined for a loaded use case.
func ExampleRunLoadedJoined() {
	var (
		r         *usecase.Runner
		tx        *database.Tx
		shipments ShipmentStore
	)
	_, err := usecase.RunLoadedJoined(context.Background(), r, acmeAdmin(), usecase.MustName("dispatch-shipment"),
		DispatchShipmentUseCase{Shipments: shipments}, DispatchShipment{ShipmentID: "shp_1"}, tx)
	fmt.Println(err)
}

// Defined.RunJoined is the same on a defined use case.
func ExampleDefined_RunJoined() {
	var (
		dispatch *usecase.Defined[DispatchNow, ShipmentDispatched]
		tx       *database.Tx
	)
	_, err := dispatch.RunJoined(context.Background(), acmeAdmin(), DispatchNow{ShipmentID: "shp_1"}, tx)
	fmt.Println(err)
}
