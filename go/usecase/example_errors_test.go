package usecase_test

import (
	"errors"
	"fmt"

	"seroni.logres.io/go/usecase"
)

// MustName names a use case for logs, metrics and the audit row's operation: a lower-case slug.
// ParseName returns an error instead of panicking, for a name that is not a literal.
func ExampleMustName() {
	fmt.Println(usecase.MustName("place-order"))

	_, err := usecase.ParseName("Place Order")
	fmt.Println(err != nil)
	// Output:
	// place-order
	// true
}

// MustErrorCode makes an UPPER_SNAKE code, the stable identifier of one failure that a client can
// switch on. Declare each once as a package variable.
func ExampleMustErrorCode() {
	var shipmentLocked = usecase.MustErrorCode("SHIPMENT_LOCKED")
	fmt.Println(shipmentLocked)

	_, err := usecase.ParseErrorCode("shipment-locked")
	fmt.Println(err)
	// Output:
	// SHIPMENT_LOCKED
	// error code must be UPPER_SNAKE: "shipment-locked"
}

// The error constructors return a *Error whose kind fixes the HTTP status: Validation 400,
// Authorization 403, NotFound 404, Conflict and BusinessRule 409, Internal 500. Return them from
// Validate, Authorize, Load or Execute; the message is shown to the caller, so keep detail out of it.
func ExampleKind() {
	errs := []*usecase.Error{
		usecase.Validation(usecase.MustErrorCode("DESTINATION_REQUIRED"), "A shipment needs a destination."),
		usecase.Authorization(usecase.MustErrorCode("NOT_YOUR_DEPOT"), "That depot is not yours."),
		usecase.NotFound(usecase.MustErrorCode("SHIPMENT_NOT_FOUND"), "There is no such shipment."),
		usecase.Conflict(usecase.MustErrorCode("REFERENCE_TAKEN"), "That reference is already used."),
		usecase.BusinessRule(usecase.MustErrorCode("ALREADY_DISPATCHED"), "The shipment has already been dispatched."),
	}
	for _, e := range errs {
		fmt.Println(e.Kind(), e.Status(), e.Code())
	}
	fmt.Println(errs[4])
	// Output:
	// VALIDATION 400 DESTINATION_REQUIRED
	// AUTHORIZATION 403 NOT_YOUR_DEPOT
	// NOT_FOUND 404 SHIPMENT_NOT_FOUND
	// CONFLICT 409 REFERENCE_TAKEN
	// BUSINESS_RULE 409 ALREADY_DISPATCHED
	// BUSINESS_RULE ALREADY_DISPATCHED: The shipment has already been dispatched.
}

// Validation is a VALIDATION error (HTTP 400); WithDetails adds string details, such as the field
// at fault, to the error the caller receives.
func ExampleValidation() {
	err := usecase.Validation(usecase.MustErrorCode("DESTINATION_REQUIRED"), "A shipment needs a destination.").
		WithDetails(map[string]string{"field": "destination"})
	fmt.Println(err.Kind(), err.Details())
	// Output: VALIDATION map[field:destination]
}

// Authorization is an AUTHORIZATION error (HTTP 403), what Authorize or AuthorizeLoaded returns to
// refuse the caller.
func ExampleAuthorization() {
	err := usecase.Authorization(usecase.MustErrorCode("NOT_YOUR_DEPOT"), "That depot is not yours.")
	fmt.Println(err.Status(), err.Message())
	// Output: 403 That depot is not yours.
}

// NotFound is a NOT_FOUND error (HTTP 404), also what a loaded use case's WhenMissing returns.
func ExampleNotFound() {
	err := usecase.NotFound(usecase.MustErrorCode("SHIPMENT_NOT_FOUND"), "There is no such shipment.")
	fmt.Println(err)
	// Output: NOT_FOUND SHIPMENT_NOT_FOUND: There is no such shipment.
}

// Conflict is a CONFLICT error (HTTP 409) for a clash the caller can resolve, such as a taken
// reference. The runner returns its own conflicts (stale aggregate, unique violation) the same way.
func ExampleConflict() {
	err := usecase.Conflict(usecase.MustErrorCode("REFERENCE_TAKEN"), "That reference is already used.")
	fmt.Println(err.Kind(), err.Status())
	// Output: CONFLICT 409
}

// StaleAggregate is the CONFLICT / STALE_AGGREGATE error for a caller's expected version that no
// longer matches. Loaded.RequireVersion and usecase.RequireVersion return it for a human-driven
// edit that carries the version it read.
func ExampleStaleAggregate() {
	err := usecase.StaleAggregate(2, 3)
	fmt.Println(err.Code(), err.Details())
	// Output: STALE_AGGREGATE map[current:3 expected:2]
}

// BusinessRule is a BUSINESS_RULE error (HTTP 409): the command is well formed and allowed but the
// domain's rules refuse it in the current state.
func ExampleBusinessRule() {
	err := usecase.BusinessRule(usecase.MustErrorCode("ALREADY_DISPATCHED"), "The shipment has already been dispatched.")
	fmt.Println(err.Kind() == usecase.KindBusinessRule, err.Kind().Status())
	// Output: true 409
}

// Internal is an INTERNAL error (HTTP 500) for a failure that is the system's, not the caller's.
// The message is fixed text naming the code; WithCause keeps what went wrong for the log, never
// for the caller.
func ExampleInternal() {
	cause := errors.New("rates service: connection refused")
	err := usecase.Internal(usecase.MustErrorCode("RATES_UNAVAILABLE")).WithCause(cause)
	fmt.Println(err.Message())
	fmt.Println(errors.Is(err, cause))
	// Output:
	// The operation could not be completed (RATES_UNAVAILABLE).
	// true
}

// AsError finds the *usecase.Error in an error, which Run always returns.
func ExampleAsError() {
	var err error = usecase.NotFound(usecase.MustErrorCode("SHIPMENT_NOT_FOUND"), "There is no such shipment.")
	if e, ok := usecase.AsError(fmt.Errorf("dispatching: %w", err)); ok && e.Kind() == usecase.KindNotFound {
		fmt.Println("404:", e.Code())
	}
	// Output: 404: SHIPMENT_NOT_FOUND
}

// An ErrorSpec declares an expected domain failure once (kind, code, summary), so a use case and
// the HTTP operation's documented errors share one definition. New uses the summary as the
// message; WithMessage gives a message for this occurrence.
func ExampleNewErrorSpec() {
	var alreadyDispatched = usecase.NewErrorSpec(usecase.KindBusinessRule,
		usecase.MustErrorCode("ALREADY_DISPATCHED"), "The shipment has already been dispatched.")

	fmt.Println(alreadyDispatched.New())
	fmt.Println(alreadyDispatched.WithMessage("Shipment shp_1 left the depot yesterday."))
	status, code, _ := alreadyDispatched.ErrorSpec()
	fmt.Println(status, code)
	// Output:
	// BUSINESS_RULE ALREADY_DISPATCHED: The shipment has already been dispatched.
	// BUSINESS_RULE ALREADY_DISPATCHED: Shipment shp_1 left the depot yesterday.
	// 409 ALREADY_DISPATCHED
}
