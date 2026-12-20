package clientsettings_test

import (
	"context"

	"seroni.logres.io/go/clientsettings"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// A setting with a typed default and a rule.
var parcelLimit = clientsettings.MustSetting("shipping.parcel-limit", 20).
	MustWithRule(func(n int) string {
		if n < 1 || n > 200 {
			return "must be between 1 and 200"
		}
		return ""
	})

// ChangeParcelLimit is the command.
type ChangeParcelLimit struct {
	usecase.NoAuditData
	Limit int
}

// ParcelLimitChanged is the event the use case emits.
type ParcelLimitChanged struct {
	Meta  event.Metadata `json:"-"`
	Limit int            `json:"limit"`
}

// Metadata returns the event's metadata.
func (e ParcelLimitChanged) Metadata() event.Metadata { return e.Meta }

// ChangeParcelLimitUseCase changes one setting of the caller's client.
type ChangeParcelLimitUseCase struct {
	Settings clientsettings.Repository
	Events   *event.Factory
}

// Validate checks the rule before anything is read: Setting.Check returns a message safe to show.
func (ChangeParcelLimitUseCase) Validate(_ context.Context, _ fw.Context, cmd ChangeParcelLimit) error {
	if msg := parcelLimit.Check(cmd.Limit); msg != "" {
		return usecase.Validation(usecase.MustErrorCode("INVALID_PARCEL_LIMIT"), msg)
	}
	return nil
}

// Authorize requires the permission to change settings.
func (ChangeParcelLimitUseCase) Authorize(_ context.Context, cx fw.Context, _ ChangeParcelLimit) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("shipping:settings:manage"))
}

// Execute reads the client's current settings (ForClient: the stored row, or an empty version-0
// aggregate for a client that has none), derives the changed ones with clientsettings.With, which
// runs the rule again, and plans Repository.Step: an insert for a first write, else an update that
// checks the version that was read. The framework supplies no use case for writing settings; this
// is the whole of it.
func (u ChangeParcelLimitUseCase) Execute(ctx context.Context, cx fw.Context, cmd usecase.Authorized[ChangeParcelLimit], db database.Conn) (*usecase.Plan[ParcelLimitChanged], error) {
	cur, err := u.Settings.ForClient(ctx, db, cx.Client())
	if err != nil {
		return nil, err
	}
	changed, err := clientsettings.With(cur.Settings(), parcelLimit, cmd.Command().Limit)
	if err != nil {
		return nil, err
	}
	ev := ParcelLimitChanged{
		Meta:  u.Events.Metadata(cx, event.MustType("acme:shipping:settings:changed"), cx.Client().String()),
		Limit: cmd.Command().Limit,
	}
	return usecase.NewPlan(ev, u.Settings.Step(cx, cur, changed)), nil
}

// Changing a client's settings is an ordinary use case whose plan holds Repository.Step; there is
// no use case, endpoint or page supplied by the module for writing.
func ExampleRepository_Step() {
	var (
		r      *usecase.Runner
		events *event.Factory
	)
	change, err := usecase.Define(r, usecase.MustName("change-parcel-limit"),
		ChangeParcelLimitUseCase{Events: events})
	if err != nil {
		return
	}
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("shipping:settings:manage"))
	_, _ = change.Run(context.Background(), cx, ChangeParcelLimit{Limit: 40})
}
