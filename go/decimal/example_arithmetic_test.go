package decimal_test

import (
	"fmt"

	"seroni.logres.io/go/decimal"
)

// Decimal arithmetic is exact: Add, Sub and Mul never lose digits, so a line total is the sum of
// its parts. New and FromInt build values from integers, with a scale for the decimal point.
func ExampleDecimal_Add() {
	price := decimal.New(1999, 2) // 19.99
	qty := decimal.FromInt(3)
	line := price.Mul(qty)
	delivery := decimal.MustParse("45.00")
	fmt.Println(line, line.Add(delivery), line.Sub(delivery))
	// Output: 59.97 104.97 14.97
}

// Neg, Abs, Sign, IsZero, Cmp and Equal compare and flip values; Equal and Cmp ignore the scale.
func ExampleDecimal_Cmp() {
	a, b := decimal.MustParse("2.50"), decimal.MustParse("2.5")
	fmt.Println(a.Cmp(b), a.Equal(b), a, b)
	credit := decimal.MustParse("12.30").Neg()
	fmt.Println(credit, credit.Abs(), credit.Sign(), decimal.MustParse("0.00").IsZero())
	// Output:
	// 0 true 2.50 2.5
	// -12.30 12.30 -1 true
}

// Scale is the number of digits after the point; Unscaled is the digits as an integer.
// NewBig takes an integer larger than int64.
func ExampleNewBig() {
	d := decimal.MustParse("1234.50")
	fmt.Println(d.Scale(), d.Unscaled())
	big := decimal.NewBig(d.Unscaled(), 4)
	fmt.Println(big)
	// Output:
	// 2 123450
	// 12.3450
}

// ParseRoundingMode reads the name of a mode from configuration; Round and Div take it.
func ExampleParseRoundingMode() {
	mode, err := decimal.ParseRoundingMode("HALF_EVEN")
	fmt.Println(mode, err, decimal.MustParse("0.125").Round(2, mode), decimal.MustParse("0.125").Round(2, decimal.HalfUp))
	_, err = decimal.ParseRoundingMode("sideways")
	fmt.Println(err != nil)
	// Output:
	// HALF_EVEN <nil> 0.12 0.13
	// true
}

// A refused operation is an *Error with a stable code, a status and a message safe to show.
func ExampleError() {
	_, err := decimal.MustParse("1").Div(decimal.MustParse("0"), 2, decimal.HalfEven)
	var de *decimal.Error
	if e, ok := err.(*decimal.Error); ok {
		de = e
	}
	fmt.Println(de.Code(), de.Status(), de.Message(), de.Code() == decimal.CodeDivisionByZero)
	custom := decimal.NewError(decimal.CodeDecimalInvalid, "not a price")
	fmt.Println(custom.Details() == nil || len(custom.Details()) == 0, custom)
	// Output:
	// DIVISION_BY_ZERO 400 division by zero true
	// true VALIDATION DECIMAL_INVALID: not a price
}
