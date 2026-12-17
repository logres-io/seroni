package money_test

import (
	"fmt"
	"time"

	"seroni.logres.io/go/decimal"
	"seroni.logres.io/go/money"
)

// A Currency is looked up by its ISO 4217 code; the codes are also constants (money.ZAR).
// MinorUnits is the number of digits after the point that the currency uses.
func ExampleCurrencyOf() {
	zar, err := money.CurrencyOf("ZAR")
	fmt.Println(zar, err, zar.MinorUnits(), money.JPY.MinorUnits(), money.MustCurrency("KWD").MinorUnits(), zar.IsZero())
	_, err = money.CurrencyOf("XXQ")
	fmt.Println(err)
	// Output:
	// ZAR <nil> 2 0 3 false
	// VALIDATION CURRENCY_UNKNOWN: unknown currency code
}

// Money is an exact amount with a currency. Of and Parse read it from text, New from a Decimal,
// Zero is the empty amount; the Must forms are for literals.
func ExampleParse() {
	m, err := money.Parse("1250.50", "ZAR")
	fmt.Println(m, err, m.Amount(), m.Currency())
	fmt.Println(money.MustOf("9.99", money.USD), money.New(decimal.New(500, 2), money.EUR), money.Zero(money.ZAR))
	_, err = money.Of("12,50", money.ZAR)
	fmt.Println(err)
	// Output:
	// 1250.50 ZAR <nil> 1250.50 ZAR
	// 9.99 USD 5.00 EUR 0.00 ZAR
	// VALIDATION DECIMAL_INVALID: not a plain decimal number
}

// Plus, Minus and Sum add amounts of one currency; mixing currencies is an error, never a guess.
func ExampleSum() {
	lines := []money.Money{money.MustParse("19.99", "ZAR"), money.MustParse("5.01", "ZAR"), money.MustParse("45.00", "ZAR")}
	total, err := money.Sum(lines)
	fmt.Println(total, err)
	left, _ := total.Minus(money.MustParse("20.00", "ZAR"))
	fmt.Println(left)
	_, err = money.Sum(nil)
	fmt.Println(err)
	// Output:
	// 70.00 ZAR <nil>
	// 50.00 ZAR
	// VALIDATION SUM_EMPTY: the sum of no amounts has no currency
}

// Cmp, Equal, Signum, IsZero, Negate and Abs compare and flip amounts.
func ExampleMoney_Cmp() {
	a, b := money.MustParse("10.00", "ZAR"), money.MustParse("12.50", "ZAR")
	c, err := a.Cmp(b)
	fmt.Println(c, err, a.Equal(b), a.Signum(), a.IsZero())
	refund := a.Negate()
	fmt.Println(refund, refund.Abs(), refund.Signum())
	// Output:
	// -1 <nil> false 1 false
	// -10.00 ZAR 10.00 ZAR -1
}

// RoundTo rounds to a chosen number of decimals (a unit price with four decimals); Round rounds
// to the currency's minor units.
func ExampleMoney_RoundTo() {
	price := money.MustParse("0.40", "ZAR").Times(decimal.MustParse("0.3333"))
	fmt.Println(price, price.RoundTo(4, decimal.HalfEven), price.Round(decimal.HalfEven))
	// Output: 0.133320 ZAR 0.1333 ZAR 0.13 ZAR
}

// An ExchangeRate says what one currency is worth in another, as of an instant.
func ExampleExchangeRate() {
	rate, err := money.NewExchangeRate(money.USD, money.ZAR, decimal.MustParse("18.3456"), time.Time{})
	fmt.Println(err, rate.From(), rate.To(), rate.Rate(), rate.AsOf().IsZero())
	_, err = money.NewExchangeRate(money.USD, money.ZAR, decimal.MustParse("0"), time.Time{})
	fmt.Println(err)
	// Output:
	// <nil> USD ZAR 18.3456 true
	// VALIDATION RATE_INVALID: the exchange rate must be greater than zero
}
