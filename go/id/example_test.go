package id_test

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/id"
)

// OrderKind and LineKind name the prefixes of two kinds of id; an empty struct implements Kind.
// The aliases are what application code uses.
type OrderKind struct{}

func (OrderKind) Prefix() string { return "ord" }

type LineKind struct{}

func (LineKind) Prefix() string { return "lin" }

type (
	OrderID = id.ID[OrderKind]
	LineID  = id.ID[LineKind]
)

// New makes a new id of a kind from the application's fw.Ids (fw.Boot.Ids in a build function). An
// OrderID cannot be passed where a LineID is expected: the compiler refuses.
func ExampleNew() {
	ids := fw.NewIds(fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)))

	orderID := id.New[OrderKind](ids)
	lineID := id.New[LineKind](ids)
	fmt.Println(strings.HasPrefix(orderID.String(), "ord_"), strings.HasPrefix(lineID.String(), "lin_"), orderID.IsZero())
	// Output: true true false
}

// Parse checks text that came from outside (a path parameter, a message): the kind's prefix, an
// underscore and a canonical TSID. Must is for literals in source and panics instead.
func ExampleParse() {
	orderID, err := id.Parse[OrderKind]("ord_000000000YGJ0")
	fmt.Println(orderID, err)

	_, err = id.Parse[OrderKind]("lin_000000000YGJ0")
	fmt.Println(errors.Is(err, id.ErrInvalid))

	fixed := id.Must[OrderKind]("ord_000000000YGJ0")
	fmt.Println(fixed == orderID)
	// Output:
	// ord_000000000YGJ0 <nil>
	// true
	// true
}

// An ID marshals as its text, so it can be a field of a JSON body or a sqlc parameter, and a
// malformed value is refused when decoded. The zero ID is refused when encoded or stored.
func ExampleID() {
	type placed struct {
		Order OrderID `json:"order"`
	}
	body, _ := json.Marshal(placed{Order: id.Must[OrderKind]("ord_000000000YGJ0")})
	fmt.Println(string(body))

	var in placed
	fmt.Println(json.Unmarshal([]byte(`{"order":"lin_1"}`), &in) != nil)

	var zero OrderID
	_, err := zero.Value()
	fmt.Println(zero.IsZero(), errors.Is(err, id.ErrInvalid))
	// Output:
	// {"order":"ord_000000000YGJ0"}
	// true
	// true true
}

// Scan reads an id from a text column, as database/sql does.
func ExampleID_Scan() {
	var orderID OrderID
	fmt.Println(orderID.Scan("ord_000000000YGJ0"), orderID)
	fmt.Println(orderID.Scan(42) != nil)
	// Output:
	// <nil> ord_000000000YGJ0
	// true
}
