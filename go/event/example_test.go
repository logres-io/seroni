package event_test

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
)

// Placed is the type of an event: {application}:{domain}:{aggregate}:{action}. Declare each as a
// package variable with MustType, which panics on a malformed literal.
var Placed = event.MustType("orders:sales:order:placed")

// OrderPlaced is an event: its JSON fields are its data, its Metadata field is tagged json:"-"
// and returned by the Metadata method.
type OrderPlaced struct {
	Meta     event.Metadata `json:"-"`
	OrderID  string         `json:"orderId"`
	Customer string         `json:"customer"`
}

func (e OrderPlaced) Metadata() event.Metadata { return e.Meta }

// ParseType checks text that came from outside, for example a type named in a subscription.
func ExampleParseType() {
	t, err := event.ParseType("orders:sales:order:placed")
	fmt.Println(t, err)

	_, err = event.ParseType("orders:sales:placed")
	fmt.Println(errors.Is(err, event.ErrInvalidType))
	// Output:
	// orders:sales:order:placed <nil>
	// true
}

// A Type knows the strings derived from it: the source, the subject of one aggregate, and the
// default message group that keeps one aggregate's events in order.
func ExampleType() {
	fmt.Println(Placed.Application(), Placed.Source())
	fmt.Println(Placed.Subject("ord_1"))
	fmt.Println(Placed.MessageGroup("ord_1"))
	fmt.Println(Placed.IsZero(), event.Type{}.IsZero())
	// Output:
	// orders orders:sales
	// sales.order.ord_1
	// sales:order:ord_1
	// false true
}

// A Factory makes the metadata of a new event with a generated TSID and the application's clock;
// the application has one, built from fw.Boot.Clock and fw.Boot.Ids. The Context supplies the
// correlation id, principal, causation and execution.
func ExampleFactory() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	factory := event.NewFactory(clock, fw.NewIds(clock))

	cx := fw.ContextFor(fw.MustClientID("acme")).
		WithCorrelation(fw.MustCorrelationID("corr-1")).
		WithPrincipal(fw.MustPrincipalID("usr_1"))

	placed := OrderPlaced{
		Meta:    factory.Metadata(cx, Placed, "ord_1"),
		OrderID: "ord_1", Customer: "cus_7",
	}
	m := placed.Metadata()
	principal, _ := m.PrincipalID()
	fmt.Println(m.Type(), m.Subject(), m.CorrelationID(), principal, m.Time().Format(time.DateOnly), m.SpecVersion())

	body, _ := json.Marshal(placed) // the data only: Meta is tagged json:"-"
	fmt.Println(string(body))
	// Output:
	// orders:sales:order:placed sales.order.ord_1 corr-1 usr_1 2026-12-17 1.0
	// {"orderId":"ord_1","customer":"cus_7"}
}

// New builds metadata from explicit values, for a test or a replay that must control the id and
// the time. WithMessageGroup puts events that must be delivered in order into one group.
func ExampleNew() {
	cx := fw.ContextFor(fw.MustClientID("acme")).WithCorrelation(fw.MustCorrelationID("corr-1")).
		WithPrincipal(fw.MustPrincipalID("fwu_17")).
		WithActor(fw.Actor{ID: "usr_9", Type: "principal"})

	m := event.New(cx, event.Fields{
		EventID: "evt_1", Type: Placed, SubjectID: "ord_1",
		Time: time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC),
	})
	fmt.Println(m.EventID(), m.Source(), m.MessageGroup(), m.IsZero())

	m = m.WithMessageGroup("sales:customer:cus_7") // one customer's orders in order
	fmt.Println(m.MessageGroup())

	actor, actorType, ok := m.ActorID()
	fmt.Println(actor, actorType, ok)
	_, hasCause := m.CausationID()
	_, hasExec := m.ExecutionID()
	fmt.Println(hasCause, hasExec)
	// Output:
	// evt_1 orders:sales sales:order:ord_1 false
	// sales:customer:cus_7
	// usr_9 principal true
	// false false
}

// Metadata is not event data: marshalling it fails at once, so a missing json:"-" tag is found
// by the first test.
func ExampleMetadata() {
	m := event.New(fw.ContextFor(fw.MustClientID("acme")), event.Fields{EventID: "evt_1", Type: Placed, SubjectID: "ord_1"})
	_, err := json.Marshal(m)
	fmt.Println(err != nil)
	// Output: true
}

// Event is what the use-case runner receives: any struct that returns its Metadata.
func ExampleEvent() {
	var e event.Event = OrderPlaced{OrderID: "ord_1"}
	fmt.Println(e.Metadata().IsZero()) // the runner refuses an event whose metadata is the zero value
	// Output: true
}
