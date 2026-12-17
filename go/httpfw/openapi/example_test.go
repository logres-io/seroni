package openapi_test

import (
	"fmt"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/openapi"
)

// Amount writes its own JSON, so the emitter cannot derive its schema: a SchemaProvider says how
// it is written, with Object, String and Int64.
type Amount struct {
	Currency string `json:"currency"`
	Cents    int64  `json:"cents"`
}

// JSONSchema implements openapi.SchemaProvider.
func (Amount) JSONSchema() openapi.Schema {
	return openapi.Object(
		openapi.Prop{Name: "currency", Schema: openapi.String()},
		openapi.Prop{Name: "cents", Schema: openapi.Int64()},
	)
}

// InvoiceStatus is a closed set of strings: EnumValues makes its schema an enum.
type InvoiceStatus string

// EnumValues implements openapi.EnumValuer.
func (InvoiceStatus) EnumValues() []string { return []string{"OPEN", "PAID"} }

// InvoiceSummary is a response type; the emitter walks it once and writes a closed record schema.
type InvoiceSummary struct {
	ID     string        `json:"id"`
	Status InvoiceStatus `json:"status"`
	Total  Amount        `json:"total"`
}

var getInvoiceOp = httpfw.Get[InvoiceSummary]("/api/invoices/{invoiceId}").
	ID("getInvoice").Path(httpfw.Path[string]("invoiceId")).Build()

// The OpenAPI document is written from the types of the declared operations. Types the emitter
// cannot derive implement SchemaProvider or EnumValuer; SchemaType, NameType and PropertyType on
// httpfw.Declared register one from outside.
func ExampleSchemaProvider() {
	app := fw.New("billing")
	web := httpfw.Declare(app)
	web.Info("billing", "1")
	web.Operations(getInvoiceOp)
	doc, problems := web.OpenAPI()
	text := strings.Join(strings.Fields(string(doc)), "")
	fmt.Println(len(problems), strings.Contains(text, `"enum":["OPEN","PAID"]`), strings.Contains(text, `"cents":{"type":"integer"`))
	// Output: 0 true true
}

// A type the application does not own is given its schema from outside: Array, Bool, Double,
// Int32, Int64 and String are the primitives, Of refers to another type's schema, OneOf and Union
// make alternatives, and security schemes are declared once on the Declared.
func ExampleArray() {
	app := fw.New("billing")
	web := httpfw.Declare(app)
	httpfw.SchemaType[Amount](web, openapi.Array(openapi.Int64()))
	httpfw.PropertyType[InvoiceSummary](web, "id", openapi.String())
	web.Security("billing", "apiKey", openapi.Header("X-Api-Key"))
	_ = []openapi.SecurityScheme{openapi.Bearer("JWT"), openapi.Cookie("session"), openapi.HTTPBasic(), openapi.DPoP()}
	_ = []openapi.Schema{openapi.Bool(), openapi.Double(), openapi.Int32(), openapi.Of(openapi.TypeOf[InvoiceSummary]())}
	_ = openapi.OneOf(openapi.TypeOf[InvoiceSummary](), openapi.TypeOf[Amount]())
	_ = openapi.Union("kind", openapi.Variant{Name: "invoice", Type: openapi.TypeOf[InvoiceSummary]()})
}
