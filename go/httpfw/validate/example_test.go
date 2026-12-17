package validate_test

import (
	"fmt"

	"seroni.logres.io/go/httpfw/validate"
)

type AddLineBody struct {
	SKU      string  `json:"sku"`
	Quantity int32   `json:"quantity"`
	Note     *string `json:"note"`
}

var addLine = validate.Of(
	validate.FieldOf(func(b *AddLineBody) *string { return &b.SKU },
		validate.NotBlank(), validate.MaxLength(64), validate.Pattern("[A-Z0-9][A-Z0-9-]*")),
	validate.FieldOf(func(b *AddLineBody) *int32 { return &b.Quantity }, validate.Range[int32](1, 10_000)),
	validate.FieldOf(func(b *AddLineBody) **string { return &b.Note }, validate.Ptr(validate.MaxLength(200))),
)

// A validator is declared once, next to the request body, with the rules for each field. Every
// rule that fails is reported, not only the first.
func ExampleOf() {
	for _, e := range addLine.Validate(AddLineBody{SKU: "bad sku", Quantity: 0}) {
		fmt.Println(e.Field, e.Code)
	}
	fmt.Println(len(addLine.Validate(AddLineBody{SKU: "WIDGET-1", Quantity: 3})))
	// Output:
	// sku PATTERN
	// quantity OUT_OF_RANGE
	// 0
}

// FieldOf names the field by its address, so the name in an error and in the OpenAPI document
// cannot disagree with the field that is checked.
func ExampleFieldOf() {
	v := validate.Of(
		validate.FieldOf(func(b *AddLineBody) *string { return &b.SKU }, validate.NotBlank()),
	)
	errs := v.Validate(AddLineBody{SKU: "  "})
	fmt.Println(errs[0].Field, errs[0].Code)
	// Output: sku NOT_BLANK
}

// Field takes the name as text, for a value that is not a field as it stands, such as a computed one.
func ExampleField() {
	type Transfer struct {
		FromCents, ToCents int64
	}
	v := validate.Of(
		validate.Field("balanceCents", func(t Transfer) int64 { return t.ToCents - t.FromCents },
			validate.Range[int64](0, 1_000_000)),
	)
	errs := v.Validate(Transfer{FromCents: 500, ToCents: 100})
	fmt.Println(errs[0].Field, errs[0].Code)
	// Output: balanceCents OUT_OF_RANGE
}

// For declares the same validator by binding the address of each field inside one callback;
// Bind is for a field and BindOptional for a pointer field that may be absent.
func ExampleFor() {
	v := validate.For(func(b *AddLineBody) []validate.FieldRule {
		return []validate.FieldRule{
			validate.Bind(&b.SKU, validate.NotBlank()),
			validate.Bind(&b.Quantity, validate.Range[int32](1, 100)),
			validate.BindOptional(&b.Note, validate.MaxLength(5)),
		}
	})
	long := "too long a note"
	for _, e := range v.Validate(AddLineBody{SKU: "A", Quantity: 1, Note: &long}) {
		fmt.Println(e.Field, e.Code)
	}
	// Output: note TOO_LONG
}

// None is the validator of a body whose only checks are its types.
func ExampleNone() {
	v := validate.None[AddLineBody]()
	fmt.Println(len(v.Validate(AddLineBody{})))
	// Output: 0
}

// With adds fields to a validator, for example a computed Field to one built with For.
func ExampleValidator_With() {
	v := addLine.With(validate.Field("total", func(b AddLineBody) int32 { return b.Quantity * 2 },
		validate.Range[int32](0, 10)))
	for _, e := range v.Validate(AddLineBody{SKU: "A", Quantity: 9}) {
		fmt.Println(e.Field, e.Code)
	}
	// Output: total OUT_OF_RANGE
}

// The string rules: NotBlank, MinLength, MaxLength, Pattern and OneOf.
func ExampleOneOf() {
	type Shipment struct{ Carrier, Ref string }
	v := validate.Of(
		validate.FieldOf(func(s *Shipment) *string { return &s.Carrier }, validate.OneOf("dhl", "ups")),
		validate.FieldOf(func(s *Shipment) *string { return &s.Ref }, validate.MinLength(3), validate.MaxLength(10)),
	)
	for _, e := range v.Validate(Shipment{Carrier: "fedex", Ref: "A"}) {
		fmt.Println(e.Field, e.Code)
	}
	// Output:
	// Carrier NOT_ONE_OF
	// Ref TOO_SHORT
}

// Each applies a rule to every element of a slice and Size bounds the slice; a failing element is
// reported at a path such as tags[1].
func ExampleEach() {
	type Order struct {
		Tags []string `json:"tags"`
	}
	v := validate.Of(
		validate.FieldOf(func(o *Order) *[]string { return &o.Tags },
			validate.Size[string](1, 3), validate.Each(validate.NotBlank())),
	)
	for _, e := range v.Validate(Order{Tags: []string{"rush", ""}}) {
		fmt.Println(e.Field, e.Code)
	}
	// Output: tags[1] NOT_BLANK
}

// Nested applies another validator to a nested value; a failure's path is field.nested.
func ExampleNested() {
	type Address struct {
		City string `json:"city"`
	}
	type Customer struct {
		Billing Address `json:"billing"`
	}
	address := validate.Of(validate.FieldOf(func(a *Address) *string { return &a.City }, validate.NotBlank()))
	v := validate.Of(validate.FieldOf(func(c *Customer) *Address { return &c.Billing }, validate.Nested(address)))
	e := v.Validate(Customer{})[0]
	fmt.Println(e.Field, e.Code)
	// Output: billing.city NOT_BLANK
}

// NotNull requires a pointer to be present; Custom checks with a function and documents nothing.
func ExampleCustom() {
	type Invoice struct {
		Due   *string `json:"due"`
		Cents int64   `json:"cents"`
	}
	v := validate.Of(
		validate.FieldOf(func(i *Invoice) **string { return &i.Due }, validate.NotNull[string]()),
		validate.FieldOf(func(i *Invoice) *int64 { return &i.Cents },
			validate.Custom("whole_dollars", "must be a whole number of dollars", func(c int64) bool { return c%100 == 0 })),
	)
	for _, e := range v.Validate(Invoice{Cents: 150}) {
		fmt.Println(e.Field, e.Code)
	}
	// Output:
	// due NOT_NULL
	// cents whole_dollars
}
