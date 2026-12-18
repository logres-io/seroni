package units_test

import (
	"fmt"

	"seroni.logres.io/go/decimal"
	"seroni.logres.io/go/money"
	"seroni.logres.io/go/units"
)

// A Unit is a UN/CEFACT Recommendation 20 code that knows its dimension and symbol; units
// convert only within one dimension. Parse reads a code (or the built-in aliases) from text.
func ExampleParse() {
	u, err := units.Parse("kg")
	fmt.Println(u, err, u.Code(), u.Symbol(), u.Dimension(), u.IsPackaging(), u.IsZero())
	fmt.Println(units.MustParse("XCT").IsPackaging(), units.Mass, units.EA.Dimension())
	_, err = units.Parse("furlong-ish")
	fmt.Println(err)
	// Output:
	// KGM <nil> KGM kg mass false false
	// true mass count
	// VALIDATION UNIT_UNKNOWN: unknown unit
}

// A Quantity is an exact value with a unit. Of and NewQuantity build one; Plus, Minus and Times
// do arithmetic, and adding quantities of different dimensions is an error.
func ExampleQuantity() {
	a, err := units.Of("12.5", units.KGM)
	b := units.NewQuantity(decimal.MustParse("2500"), units.GRM)
	sum, err2 := a.Plus(b)
	fmt.Println(a, err, sum, err2)
	diff, _ := a.Minus(b)
	double, _ := a.Times(decimal.FromInt(2))
	c, _ := a.Cmp(b)
	fmt.Println(diff, double, c, a.Equal(units.NewQuantity(decimal.MustParse("12.5"), units.KGM)), a.Signum(), a.IsZero(), a.Value(), a.Unit())
	_, err = a.Plus(units.MustParseQuantity("1", "MTR"))
	fmt.Println(err)
	// Output:
	// 12.5 KGM <nil> 15.0 KGM <nil>
	// 10.0 KGM 25.0 KGM 1 true 1 false 12.5 KGM
	// VALIDATION DIMENSION_MISMATCH: the units are of different dimensions
}

// ChargeableWeight needs a DensityFactor: kilograms per cubic metre, or the divisor in cm3 per kg.
func ExampleDivisor() {
	road, err := units.Divisor(decimal.MustParse("6000"))
	if err != nil {
		fmt.Println(err)
		return
	}
	w, err := units.ChargeableWeight(units.MustParseQuantity("10", "KGM"),
		units.MustParseQuantity("120000", "CMQ"), road, 2, decimal.HalfUp)
	fmt.Println(w, err)
	// Output: 20.00 KGM <nil>
}

// A Packaging converts between the levels of a pack hierarchy: each level holds a count of the
// level below, and a quantity breaks down into the largest whole levels.
func ExamplePackaging_Convert() {
	p, _ := units.NewPackaging(units.C62)
	p, _ = p.Level(units.XCT, 24)
	p, _ = p.Level(units.XPX, 40)
	cartons, err := p.ConvertExact(units.MustParseQuantity("480", "C62"), units.XCT)
	fmt.Println(cartons, err, p.Levels())
	pallets, err := p.Convert(units.MustParseQuantity("1000", "C62"), units.XPX, 2, decimal.HalfEven)
	fmt.Println(pallets, err)
	// Output:
	// 20 XCT <nil> [C62 XCT XPX]
	// 1.04 XPX <nil>
}

// A UnitPrice is a price per unit: Per and Price read it back, and Times prices a quantity in
// that unit or in any unit of the same dimension, rounded.
func ExampleUnitPrice() {
	price, _ := units.NewUnitPrice(money.MustParse("0.40", "ZAR"), units.KGM)
	charge, err := price.Times(units.MustParseQuantity("7.8312", "TNE"), 2, decimal.HalfEven)
	fmt.Println(charge, err, price.Per(), price.Price())
	// Output: 3132.48 ZAR <nil> KGM 0.40 ZAR
}

// A Registry reads unit text with an application's own aliases.
func ExampleRegistry_Parse() {
	r, _ := units.Builtin().With("KILO", units.KGM)
	u, err := r.Parse("Kilo")
	fmt.Println(u, err)
	// Output: KGM <nil>
}
