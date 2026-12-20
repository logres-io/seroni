package mustliteral

import (
	"fmt"
	"strings"

	"seroni.logres.io/go/decimal"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/money"
	"seroni.logres.io/go/secrets"
	"seroni.logres.io/go/units"
	"seroni.logres.io/go/usecase"
)

// checks maps each single-argument framework Must... function to the Parse... function it wraps.
// A single-argument Must... function missing here is reported where it is called, so the table
// cannot fall behind.
var checks = map[string]func(string) error{
	"seroni.logres.io/go/fw.MustClientID":        errOf(fw.ParseClientID),
	"seroni.logres.io/go/fw.MustPrincipalID":     errOf(fw.ParsePrincipalID),
	"seroni.logres.io/go/fw.MustApplicationCode": errOf(fw.ParseApplicationCode),
	"seroni.logres.io/go/fw.MustCorrelationID":   errOf(fw.ParseCorrelationID),
	"seroni.logres.io/go/fw.MustCausationID":     errOf(fw.ParseCausationID),
	"seroni.logres.io/go/fw.MustExecutionID":     errOf(fw.ParseExecutionID),
	"seroni.logres.io/go/fw.MustPermission":      errOf(fw.ParsePermission),
	"seroni.logres.io/go/fw.MustIDPrefix":        errOf(fw.ParseIDPrefix),
	"seroni.logres.io/go/event.MustType":         errOf(event.ParseType),
	"seroni.logres.io/go/usecase.MustName":       errOf(usecase.ParseName),
	"seroni.logres.io/go/usecase.MustErrorCode":  errOf(usecase.ParseErrorCode),
	"seroni.logres.io/go/usecase.MustJobType":    errOf(usecase.NewJobType[struct{}]),
	"seroni.logres.io/go/locks.MustServiceKey":   errOf(locks.ServiceKey),
	"seroni.logres.io/go/secrets.MustParseRef":   errOf(secrets.ParseRef),
	"seroni.logres.io/go/decimal.MustParse":      errOf(decimal.Parse),
	"seroni.logres.io/go/money.MustCurrency":     errOf(money.CurrencyOf),
	"seroni.logres.io/go/units.MustParse":        errOf(units.Parse),
	"seroni.logres.io/go/id.Must":                checkPrefixedID,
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
	"seroni.logres.io/go/money.MustParse":         errOf2(money.Parse),
	"seroni.logres.io/go/units.MustParseQuantity": errOf2(units.ParseQuantity),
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
