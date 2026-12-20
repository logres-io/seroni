package usecasetest_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// Pallet is the aggregate the use cases below work on.
type Pallet struct {
	ID, Depot string
	Sealed    bool
}

// AuditEntity names the aggregate for the audit row.
func (p Pallet) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Pallet", ID: p.ID} }

// PalletBuilt and PalletSealed are the events.
type (
	PalletBuilt struct {
		Meta     event.Metadata `json:"-"`
		PalletID string         `json:"palletId"`
	}
	PalletSealed struct {
		Meta     event.Metadata `json:"-"`
		PalletID string         `json:"palletId"`
	}
)

// Metadata returns the event's metadata.
func (e PalletBuilt) Metadata() event.Metadata { return e.Meta }

// Metadata returns the event's metadata.
func (e PalletSealed) Metadata() event.Metadata { return e.Meta }

// BuildPallet and SealPallet are the commands.
type (
	BuildPallet struct {
		usecase.NoAuditData
		Depot string
	}
	SealPallet struct {
		usecase.NoAuditData
		PalletID string
	}
)

var manage = fw.MustPermission("depot:pallet:manage")

// stamp makes event metadata with a fixed id and time, so the example prints the same every run;
// an application's use case takes an *event.Factory.
func stamp(cx fw.Context, t, subject string) event.Metadata {
	return event.New(cx, event.Fields{
		EventID: "evt_1", Type: event.MustType(t), SubjectID: subject,
		Time: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
	})
}

// palletTable is the repository the use cases write through. Planning never calls Insert or Update,
// and Find is only called by a loaded use case's Load: here it answers from memory.
type palletTable struct{ rows map[string]Pallet }

func (t palletTable) Find(_ context.Context, _ database.Conn, client fw.ClientID, id string) (usecase.Loaded[Pallet], bool, error) {
	p, ok := t.rows[id]
	if !ok {
		return usecase.Loaded[Pallet]{}, false, nil
	}
	return usecase.LoadedFrom(client, 1, p), true, nil
}

func (palletTable) Insert(context.Context, *database.Tx, fw.ClientID, Pallet) error { return nil }

func (palletTable) Update(context.Context, *database.Tx, fw.ClientID, Pallet, usecase.VersionCheck) (int64, error) {
	return 1, nil
}

func (palletTable) Delete(context.Context, *database.Tx, fw.ClientID, Pallet, usecase.VersionCheck) (int64, error) {
	return 1, nil
}

// BuildPalletUseCase is a plain use case: validate, authorize, execute.
type BuildPalletUseCase struct {
	Pallets usecase.Repository[Pallet, string]
}

// Validate refuses a command with no depot.
func (BuildPalletUseCase) Validate(_ context.Context, _ fw.Context, cmd BuildPallet) error {
	if cmd.Depot == "" {
		return usecase.Validation(usecase.MustErrorCode("DEPOT_REQUIRED"), "A pallet is built at a depot.")
	}
	return nil
}

// Authorize requires the permission to manage pallets.
func (BuildPalletUseCase) Authorize(_ context.Context, cx fw.Context, _ BuildPallet) (usecase.Grant, error) {
	return usecase.Require(cx, manage)
}

// Execute plans the insert and the event.
func (u BuildPalletUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[BuildPallet], _ database.Conn) (*usecase.Plan[PalletBuilt], error) {
	p := Pallet{ID: "plt_1", Depot: cmd.Command().Depot}
	return usecase.NewPlan(PalletBuilt{Meta: stamp(cx, "acme:depot:pallet:built", p.ID), PalletID: p.ID},
		usecase.Insert(usecase.NewFresh(cx, p), u.Pallets)), nil
}

// SealPalletUseCase is a loaded use case: it works on one stored pallet.
type SealPalletUseCase struct {
	usecase.NoValidation[SealPallet]
	usecase.NoRecordCheck[SealPallet, usecase.Loaded[Pallet]]
	Pallets usecase.Repository[Pallet, string]
}

// Authorize requires the permission to manage pallets.
func (SealPalletUseCase) Authorize(_ context.Context, cx fw.Context, _ SealPallet) (usecase.Grant, error) {
	return usecase.Require(cx, manage)
}

// Load finds the pallet of the caller's client.
func (u SealPalletUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[SealPallet], db database.Conn) (usecase.Loaded[Pallet], bool, error) {
	return u.Pallets.Find(ctx, db, cx.Client(), cmd.Command().PalletID)
}

// WhenMissing is the error of a pallet that is not there.
func (SealPalletUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(usecase.MustErrorCode("PALLET_NOT_FOUND"), "There is no such pallet.")
}

// Execute plans the update and the event, or no change for a pallet that is already sealed.
func (u SealPalletUseCase) Execute(_ context.Context, cx fw.Context, _ usecase.Authorized[SealPallet], l usecase.Loaded[Pallet], _ database.Conn) (*usecase.Plan[PalletSealed], error) {
	p := l.Get()
	if p.Sealed {
		return usecase.NoChangeBecause[PalletSealed]("already sealed"), nil
	}
	p.Sealed = true
	return usecase.NewPlan(PalletSealed{Meta: stamp(cx, "acme:depot:pallet:sealed", p.ID), PalletID: p.ID},
		usecase.Update(l.With(p), u.Pallets)), nil
}

// A use case can be unit-tested without a database: usecase.PlanAuthorizedOf runs its Validate,
// Authorize and Execute phases and returns the plan, a value, without opening a transaction. The
// test reads the plan's result event with Plan.Event and IsNoChange, and the refusals that Validate
// and Authorize make come back as the *usecase.Error a caller would get. PlanLoadedAuthorizedOf does
// the same for a loaded use case, adding Load and AuthorizeLoaded. Pass nil for the database when
// Load and Execute do not use it (here the repository answers from memory), or a real *database.DB
// when they do.
//
// What this does not cover: the plan's steps are not readable, so it does not show what would be
// written; and nothing checks the repository's SQL. Use usecasetest.Repository for the repository
// and a run through a Runner on a database, with AssertEmitted, for the writes.
func Example_planWithoutDatabase() {
	ctx := context.Background()
	acme := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(manage)
	pallets := palletTable{rows: map[string]Pallet{"plt_1": {ID: "plt_1", Depot: "RTM"}, "plt_2": {ID: "plt_2", Sealed: true}}}

	plan, err := usecase.PlanAuthorizedOf(ctx, acme, nil, BuildPalletUseCase{Pallets: pallets}, BuildPallet{Depot: "RTM"})
	built, _ := plan.Event()
	fmt.Println("built:", built.PalletID, built.Metadata().Type(), err)

	for _, tc := range []struct {
		name string
		cx   fw.Context
		cmd  BuildPallet
	}{
		{"no depot", acme, BuildPallet{}},
		{"no permission", fw.ContextFor(fw.MustClientID("acme")), BuildPallet{Depot: "RTM"}},
	} {
		_, err := usecase.PlanAuthorizedOf(ctx, tc.cx, nil, BuildPalletUseCase{Pallets: pallets}, tc.cmd)
		e, ok := usecase.AsError(err)
		if !ok {
			return
		}
		fmt.Println(tc.name+":", e.Kind(), e.Code())
	}

	seal := SealPalletUseCase{Pallets: pallets}
	plan2, err := usecase.PlanLoadedAuthorizedOf(ctx, acme, nil, seal, SealPallet{PalletID: "plt_1"})
	sealed, _ := plan2.Event()
	fmt.Println("sealed:", sealed.PalletID, plan2.IsNoChange(), err)

	plan3, _ := usecase.PlanLoadedAuthorizedOf(ctx, acme, nil, seal, SealPallet{PalletID: "plt_2"})
	fmt.Println("again:", plan3.IsNoChange())

	_, err = usecase.PlanLoadedAuthorizedOf(ctx, acme, nil, seal, SealPallet{PalletID: "plt_9"})
	e, ok := usecase.AsError(err)
	if !ok {
		return
	}
	fmt.Println("missing:", e.Kind(), e.Code())
	// Output:
	// built: plt_1 acme:depot:pallet:built <nil>
	// no depot: VALIDATION DEPOT_REQUIRED
	// no permission: AUTHORIZATION PERMISSION_REQUIRED
	// sealed: plt_1 false <nil>
	// again: true
	// missing: NOT_FOUND PALLET_NOT_FOUND
}
