package a

import (
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/money"
	"seroni.logres.io/go/secrets"
	"seroni.logres.io/go/units"
	"seroni.logres.io/go/usecase"
)

const goodClient = "acme"

var (
	_ = fw.MustClientID("acme")
	_ = fw.MustClientID(goodClient)
	_ = fw.MustClientID("a:b")                 // want `MustClientID: invalid id: ClientId must match`
	_ = fw.MustApplicationCode("Orders")       // want `MustApplicationCode: invalid id`
	_ = fw.MustPermission("orders:orders:write")
	_ = fw.MustPermission("orders::write")     // want `MustPermission: invalid id`
	_ = fw.MustIDPrefix("ord")
	_ = fw.MustIDPrefix("or_d")                // want `MustIDPrefix: TSID prefix must match`
	_ = secrets.MustParseRef("stripe:key")
	_ = secrets.MustParseRef("BAD:key")        // want `MustParseRef: not a secret reference`
	_ = money.MustParse("12.50", "ZAR")
	_ = money.MustParse("12.50", "ZZZ")        // want `MustParse:`
	_ = units.MustParseQuantity("10", "KGM")
	_ = units.MustParseQuantity("10", "NOPE")  // want `MustParseQuantity:`
	_ = usecase.MustJobType[export]("orders:billing:export")
	_ = usecase.MustJobType[export]("orders:billing:*")      // want `MustJobType: invalid job type`
	_ = usecase.MustJobType[export]("Orders:billing:export") // want `MustJobType: invalid job type`
)

type export struct{ InvoiceID string }

func dynamicJob(s string) usecase.JobType[export] {
	return usecase.MustJobType[export](s) // want `MustJobType takes a string literal`
}

func dynamic(s string) fw.ClientID {
	return fw.MustClientID(s) // want `MustClientID takes a string literal`
}
