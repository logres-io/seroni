package mustliteral

import (
	"fmt"
	"strings"

	"tarva.logres.io/go/decimal"
	"tarva.logres.io/go/event"
	"tarva.logres.io/go/fw"
	"tarva.logres.io/go/locks"
	"tarva.logres.io/go/money"
	"tarva.logres.io/go/secrets"
	"tarva.logres.io/go/units"
	"tarva.logres.io/go/usecase"
)

// checks maps each single-argument framework Must... function to the Parse... function it wraps.
// A single-argument Must... function missing here is reported where it is called, so the table
// cannot fall behind.
var checks = map[string]func(string) error{
	"tarva.logres.io/go/fw.MustClientID":        errOf(fw.ParseClientID),
	"tarva.logres.io/go/fw.MustPrincipalID":     errOf(fw.ParsePrincipalID),
	"tarva.logres.io/go/fw.MustApplicationCode": errOf(fw.ParseApplicationCode),
	"tarva.logres.io/go/fw.MustCorrelationID":   errOf(fw.ParseCorrelationID),
	"tarva.logres.io/go/fw.MustCausationID":     errOf(fw.ParseCausationID),
	"tarva.logres.io/go/fw.MustExecutionID":     errOf(fw.ParseExecutionID),
	"tarva.logres.io/go/fw.MustPermission":      errOf(fw.ParsePermission),
	"tarva.logres.io/go/fw.MustIDPrefix":        errOf(fw.ParseIDPrefix),
	"tarva.logres.io/go/event.MustType":         errOf(event.ParseType),
	"tarva.logres.io/go/usecase.MustName":       errOf(usecase.ParseName),
	"tarva.logres.io/go/usecase.MustErrorCode":  errOf(usecase.ParseErrorCode),
	"tarva.logres.io/go/locks.MustServiceKey":   errOf(locks.ServiceKey),
	"tarva.logres.io/go/secrets.MustParseRef":   errOf(secrets.ParseRef),
	"tarva.logres.io/go/decimal.MustParse":      errOf(decimal.Parse),
	"tarva.logres.io/go/money.MustCurrency":     errOf(money.CurrencyOf),
	"tarva.logres.io/go/units.MustParse":        errOf(units.Parse),
	"tarva.logres.io/go/id.Must":                checkPrefixedID,
}

func checkPrefixedID(s string) error {
	prefix, tail, ok := strings.Cut(s, "_")
	if !ok {
		return fmt.Errorf("%q is not <prefix>_<TSID>", s)
	}
	if _, err := fw.ParseIDPrefix(prefix); err != nil {
		return err
	}
	if !fw.CanonicalTSID(tail) {
		return fmt.Errorf("%q does not end with a canonical 13-character TSID", s)
	}
	return nil
}

// checks2 maps two-string-argument framework Must... functions to the Parse... function they wrap.
var checks2 = map[string]func(string, string) error{
	"tarva.logres.io/go/money.MustParse":         errOf2(money.Parse),
	"tarva.logres.io/go/units.MustParseQuantity": errOf2(units.ParseQuantity),
}

func errOf[T any](parse func(string) (T, error)) func(string) error {
	return func(s string) error {
		_, err := parse(s)
		return err
	}
}

func errOf2[T any](parse func(string, string) (T, error)) func(string, string) error {
	return func(a, b string) error {
		_, err := parse(a, b)
		return err
	}
}
