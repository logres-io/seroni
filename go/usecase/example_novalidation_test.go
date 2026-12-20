package usecase_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// DispatchNow is a command with nothing to check: only an id.
type DispatchNow struct {
	usecase.NoAuditData
	ShipmentID string
}

// DispatchNowUseCase embeds NoValidation: "nothing to validate" is a visible choice in the
// declaration, and a Validate method with a drifted signature does not compile.
type DispatchNowUseCase struct {
	usecase.NoValidation[DispatchNow]
}

// Authorize is deliberately open here; Public is greppable.
func (DispatchNowUseCase) Authorize(context.Context, fw.Context, DispatchNow) (usecase.Grant, error) {
	return usecase.Public(), nil
}

// Execute plans only an event.
func (DispatchNowUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[DispatchNow], _ database.Conn) (*usecase.Plan[ShipmentDispatched], error) {
	id := cmd.Command().ShipmentID
	return usecase.NewPlan(ShipmentDispatched{Meta: meta(cx, shipmentDispatched, id), ShipmentID: id}), nil
}

// NoValidation is embedded by a use case that has nothing to validate; it accepts every command.
func ExampleNoValidation() {
	plan, err := usecase.PlanAuthorizedOf(context.Background(), acmeAdmin(), nil, DispatchNowUseCase{}, DispatchNow{ShipmentID: "shp_7"})
	if err != nil {
		fmt.Println(err)
		return
	}
	ev, _ := plan.Event()
	fmt.Println(ev.ShipmentID)
	// Output: shp_7
}
