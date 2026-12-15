package validate_test

import (
	"slices"
	"strings"
	"testing"

	"seroni.logres.io/go/httpfw/validate"
)

type line struct {
	SKU      string
	Quantity int32
}

var lineV = validate.Of(
	validate.Field("sku", func(l line) string { return l.SKU }, validate.NotBlank()),
	validate.Field("quantity", func(l line) int32 { return l.Quantity }, validate.Range[int32](1, 99)),
)

type widget struct {
	Name  string
	Code  string
	Note  *string
	Qty   int32
	Ratio float64
	Tags  []string
	Line  line
	Lines []line
	Color string
	Free  string
}

var widgetV = validate.Of(
	validate.Field("name", func(w widget) string { return w.Name }, validate.NotBlank(), validate.MaxLength(100)),
	validate.Field("code", func(w widget) string { return w.Code }, validate.MinLength(3), validate.MaxLength(12), validate.Pattern("[A-Z][A-Z0-9-]*")),
	validate.Field("note", func(w widget) *string { return w.Note }, validate.Ptr(validate.MaxLength(500))),
	validate.Field("qty", func(w widget) int32 { return w.Qty }, validate.Range[int32](1, 1000)),
	validate.Field("ratio", func(w widget) float64 { return w.Ratio }, validate.Range(0.5, 2.5)),
	validate.Field("tags", func(w widget) []string { return w.Tags }, validate.Size[string](1, 5), validate.Each(validate.MaxLength(20))),
	validate.Field("color", func(w widget) string { return w.Color }, validate.OneOf("red", "green")),
	validate.Field("line", func(w widget) line { return w.Line }, validate.Nested(lineV)),
	validate.Field("lines", func(w widget) []line { return w.Lines }, validate.Each(validate.Nested(lineV))),
	validate.Field("free", func(w widget) string { return w.Free }, validate.Custom("NOPE", "must not be nope", func(s string) bool { return s != "nope" })),
)

func good() widget {
	return widget{Name: "n", Code: "ABC", Qty: 5, Ratio: 1, Tags: []string{"a"}, Color: "red", Line: line{"x", 1}, Lines: []line{{"y", 2}}}
}

func codes(errs []validate.FieldError) []string {
	var out []string
	for _, e := range errs {
		out = append(out, e.Field+"="+e.Code)
	}
	return out
}

func TestValidWidget(t *testing.T) {
	if errs := widgetV.Validate(good()); len(errs) != 0 {
		t.Fatalf("want no errors, got %v", errs)
	}
}

func TestEveryRuleFailsWithItsCodeAndPath(t *testing.T) {
	w := widget{
		Name: " ", Code: "ab!", Note: new(string(make([]rune, 501))), Qty: 0, Ratio: 9, Tags: []string{"a", "b", "c", "d", "e", "f"},
		Color: "blue", Line: line{"", 100}, Lines: []line{{"ok", 1}, {" ", 1}}, Free: "nope",
	}
	got := codes(widgetV.Validate(w))
	want := []string{
		"name=NOT_BLANK", "code=PATTERN", "note=TOO_LONG", "qty=OUT_OF_RANGE", "ratio=OUT_OF_RANGE", "tags=SIZE",
		"color=NOT_ONE_OF", "line.sku=NOT_BLANK", "line.quantity=OUT_OF_RANGE", "lines[1].sku=NOT_BLANK", "free=NOPE",
	}
	// code is too short? "ab!" is 3 chars: min 3 passes, the pattern fails
	if !slices.Equal(got, want) {
		t.Fatalf("errors differ\n want %v\n  got %v", want, got)
	}
}

func TestMessagesNeverContainTheValue(t *testing.T) {
	w := good()
	w.Name = "   "
	w.Code = "secret-value-1"
	for _, e := range widgetV.Validate(w) {
		if e.Field == "code" && (e.Message != "has an invalid format" && e.Message != "must be at most 12 characters") {
			t.Errorf("unexpected message %q", e.Message)
		}
	}
}

func TestNaNFailsRange(t *testing.T) {
	w := good()
	nan := 0.0
	w.Ratio = nan / nan
	if got := codes(widgetV.Validate(w)); !slices.Equal(got, []string{"ratio=OUT_OF_RANGE"}) {
		t.Fatalf("want ratio out of range, got %v", got)
	}
}

func TestNilPointerPassesPtrRules(t *testing.T) {
	w := good()
	w.Note = nil
	if errs := widgetV.Validate(w); len(errs) != 0 {
		t.Fatal(errs)
	}
}

func TestOneOfMessageListsSortedValues(t *testing.T) {
	w := good()
	w.Color = "blue"
	errs := widgetV.Validate(w)
	if len(errs) != 1 || errs[0].Message != "must be one of: green, red" {
		t.Fatalf("got %v", errs)
	}
}

func TestDescribeExposesConstraintsAsData(t *testing.T) {
	found := widgetV.Fields()
	if len(found) != 10 {
		t.Fatalf("want 10 fields, got %d", len(found))
	}
	first := func(name string, want int) validate.Constraint {
		t.Helper()
		for _, f := range found {
			if f.Name == name {
				if len(f.Constraints) != want {
					t.Fatalf("%s: want %d constraints, got %v", name, want, f.Constraints)
				}
				return f.Constraints[0]
			}
		}
		t.Fatalf("no field %s", name)
		return validate.NoneConstraint{}
	}
	code := found[1]
	if code.Name != "code" || len(code.Constraints) != 3 {
		t.Fatalf("code: %v", code)
	}
	if p, ok := code.Constraints[2].(validate.PatternConstraint); !ok || p.Regex != "[A-Z][A-Z0-9-]*" {
		t.Errorf("code pattern: %#v", code.Constraints[2])
	}
	if r, ok := first("qty", 1).(validate.RangeConstraint); !ok || r.Min != "1" || r.Max != "1000" {
		t.Errorf("qty range: %#v", first("qty", 1))
	}
	if r, ok := first("ratio", 1).(validate.RangeConstraint); !ok || r.Min != "0.5" || r.Max != "2.5" {
		t.Errorf("ratio range: %#v", first("ratio", 1))
	}
	if _, ok := first("free", 1).(validate.NoneConstraint); !ok {
		t.Errorf("custom documents nothing: %#v", first("free", 1))
	}
	tags := found[5]
	if tags.Name != "tags" || len(tags.Constraints) != 2 {
		t.Fatalf("tags: %v", tags)
	}
	if e, ok := tags.Constraints[1].(validate.EachConstraint); !ok {
		t.Errorf("tags each: %#v", tags.Constraints[1])
	} else if m, ok := e.Element.(validate.MaxLengthConstraint); !ok || m.Max != 20 {
		t.Errorf("tags each element: %#v", e.Element)
	}
	if _, ok := first("line", 1).(validate.ValidConstraint); !ok {
		t.Errorf("nested: %#v", first("line", 1))
	}
	if o, ok := first("color", 1).(validate.OneOfConstraint); !ok || !slices.Equal(o.Values, []any{"red", "green"}) {
		t.Errorf("oneOf keeps declaration order: %#v", first("color", 1))
	}
}

func TestPatternIsWholeString(t *testing.T) {
	w := good()
	w.Code = "ABC def"
	if got := codes(widgetV.Validate(w)); !slices.Equal(got, []string{"code=PATTERN"}) {
		t.Fatalf("want a pattern failure for a partial match, got %v", got)
	}
}

// ---- FieldOf ---------------------------------------------------------------------------------------

type place struct {
	Name     string   `json:"name"`
	Refs     []string `json:"refs,omitzero"`
	Fleets   []line   `json:"fleets"`
	FromDate string   `json:"fromDate"`
	ToDate   string   `json:"toDate"`
	Note     *string  `json:"note,omitzero"`
	Untagged int32
	Hidden   string `json:"-"`
	Inner    *line  `json:"inner"`
	MarkA    struct{}
	MarkB    struct{}
	private  string
}

var placeV = validate.Of(
	validate.FieldOf(func(p *place) *string { return &p.Name }, validate.NotBlank()),
	validate.FieldOf(func(p *place) *[]string { return &p.Refs }, validate.Size[string](0, 2)),
	validate.FieldOf(func(p *place) *[]line { return &p.Fleets }, validate.Each(validate.Nested(lineV))),
	validate.FieldOf(func(p *place) *string { return &p.FromDate }, validate.MinLength(10)),
	validate.FieldOf(func(p *place) *string { return &p.ToDate }, validate.MaxLength(10)),
	validate.FieldOf(func(p *place) **string { return &p.Note }, validate.Ptr(validate.MaxLength(3))),
	validate.FieldOf(func(p *place) *int32 { return &p.Untagged }, validate.Range[int32](0, 9)),
)

func TestFieldOfNamesAFieldByItsJSONNameAndChecksThatField(t *testing.T) {
	t.Parallel()
	var names []string
	for _, f := range placeV.Fields() {
		names = append(names, f.Name+":"+f.Type.String())
	}
	want := []string{
		"name:string", "refs:[]string", "fleets:[]validate_test.line", "fromDate:string", "toDate:string", "note:*string", "Untagged:int32",
	}
	if !slices.Equal(names, want) {
		t.Fatalf("the names and types are %v, want %v", names, want)
	}

	if errs := placeV.Validate(place{Name: "n", FromDate: "2026-01-01", ToDate: "2026-01-02"}); len(errs) != 0 {
		t.Fatalf("a valid value has errors: %v", errs)
	}
	bad := place{
		Name: " ", Refs: []string{"a", "b", "c"}, Fleets: []line{{"x", 1}, {"", 1}}, FromDate: "short",
		ToDate: "far too long a date", Note: new("long"), Untagged: 10,
	}
	got := codes(placeV.Validate(bad))
	wantCodes := []string{
		"name=NOT_BLANK", "refs=SIZE", "fleets[1].sku=NOT_BLANK", "fromDate=TOO_SHORT", "toDate=TOO_LONG", "note=TOO_LONG", "Untagged=OUT_OF_RANGE",
	}
	if !slices.Equal(got, wantCodes) {
		t.Fatalf("got %v, want %v", got, wantCodes)
	}
}

func TestFieldOfAndFieldMixInOneValidatorAndKeepTheirOrder(t *testing.T) {
	t.Parallel()
	v := validate.Of(
		validate.Field("toDate", func(p place) string { return p.ToDate }, validate.NotBlank()),
		validate.FieldOf(func(p *place) *string { return &p.Name }, validate.NotBlank()),
		validate.Field("fromDate", func(p place) string { return p.FromDate }, validate.NotBlank()),
	)
	got := codes(v.Validate(place{}))
	if want := []string{"toDate=NOT_BLANK", "name=NOT_BLANK", "fromDate=NOT_BLANK"}; !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestValidatingDoesNotChangeTheValueItIsGiven(t *testing.T) {
	t.Parallel()
	v := validate.Of(validate.FieldOf(func(p *place) *string { p.Name = "changed"; return &p.Name }, validate.NotBlank()))
	given := place{Name: "kept"}
	v.Validate(given)
	if given.Name != "kept" {
		t.Fatalf("the caller's value was changed to '%s'", given.Name)
	}
}

var elsewhere string

func TestFieldOfRefusesAGetterThatDoesNotNameOneField(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name    string
		declare func()
		want    string
	}{
		{"a type that is not a struct", func() {
			validate.FieldOf(func(s *string) *string { return s })
		}, "string is not a struct"},
		{"nil", func() {
			validate.FieldOf(func(*place) *string { return nil })
		}, "returned nil"},
		{"a package variable", func() {
			validate.FieldOf(func(*place) *string { return &elsewhere })
		}, "does not return the address of one of its exported fields"},
		{"a copy of the field", func() {
			validate.FieldOf(func(p *place) *string { name := p.Name; return &name })
		}, "does not return the address of one of its exported fields"},
		{"an unexported field", func() {
			validate.FieldOf(func(p *place) *string { return &p.private })
		}, "does not return the address of one of its exported fields"},
		{"a field of a nested struct, through a nil pointer", func() {
			validate.FieldOf(func(p *place) *string { return &p.Inner.SKU })
		}, "panicked on a zero value"},
		{"a field kept out of the body", func() {
			validate.FieldOf(func(p *place) *string { return &p.Hidden })
		}, `the field Hidden of validate_test.place is tagged json:"-"`},
		{"a field of size zero", func() {
			validate.FieldOf(func(p *place) *struct{} { return &p.MarkB })
		}, "is that of 2 fields (MarkA, MarkB)"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			got := panicOf(c.declare)
			if !strings.HasPrefix(got, "validate.FieldOf: ") || !strings.Contains(got, c.want) {
				t.Fatalf("the panic is '%s', want one that says '%s'", got, c.want)
			}
		})
	}
}

func TestAFieldGivenTwiceIsRefused(t *testing.T) {
	t.Parallel()
	for name, declare := range map[string]func(){
		"two FieldOf of one field": func() {
			validate.Of(
				validate.FieldOf(func(p *place) *string { return &p.FromDate }, validate.NotBlank()),
				validate.FieldOf(func(p *place) *string { return &p.FromDate }, validate.MaxLength(10)),
			)
		},
		"a Field and a FieldOf of one name": func() {
			validate.Of(
				validate.Field("fromDate", func(p place) string { return p.ToDate }, validate.NotBlank()),
				validate.FieldOf(func(p *place) *string { return &p.FromDate }, validate.MaxLength(10)),
			)
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if got, want := panicOf(declare), "validate.Of: the field 'fromDate' of validate_test.place is given twice"; !strings.HasPrefix(got, want) {
				t.Fatalf("the panic is '%s', want one that starts '%s'", got, want)
			}
		})
	}
}

// panicOf runs f and returns the text it panicked with, or the empty string.
func panicOf(f func()) (text string) {
	defer func() {
		if r := recover(); r != nil {
			text, _ = r.(string)
		}
	}()
	f()
	return ""
}

// The same three rules over the same value, named as text and named by the field. FieldOf copies
// the value to the heap once for each call of Validate; Field copies it once for each field.
var (
	benchByName = validate.Of(
		validate.Field("name", func(p place) string { return p.Name }, validate.NotBlank(), validate.MaxLength(100)),
		validate.Field("refs", func(p place) []string { return p.Refs }, validate.Size[string](0, 5)),
		validate.Field("fromDate", func(p place) string { return p.FromDate }, validate.MinLength(10)),
	)
	benchByField = validate.Of(
		validate.FieldOf(func(p *place) *string { return &p.Name }, validate.NotBlank(), validate.MaxLength(100)),
		validate.FieldOf(func(p *place) *[]string { return &p.Refs }, validate.Size[string](0, 5)),
		validate.FieldOf(func(p *place) *string { return &p.FromDate }, validate.MinLength(10)),
	)
	benchValue = place{Name: "depot", Refs: []string{"a", "b"}, FromDate: "2026-01-01"}
)

func BenchmarkValidateFieldsNamedAsText(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if errs := benchByName.Validate(benchValue); errs != nil {
			b.Fatal(errs)
		}
	}
}

func BenchmarkValidateFieldsNamedByFieldOf(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if errs := benchByField.Validate(benchValue); errs != nil {
			b.Fatal(errs)
		}
	}
}

// ---- For / Bind / BindOptional ---------------------------------------------------------------------

func TestForBindsFieldsOnceAndChecksOptionalPointers(t *testing.T) {
	t.Parallel()
	calls := 0
	v := validate.For(func(p *place) []validate.FieldRule {
		calls++
		return []validate.FieldRule{
			validate.Bind(&p.Name, validate.NotBlank()),
			validate.Bind(&p.Refs, validate.Size[string](0, 2)),
			validate.Bind(&p.Fleets, validate.Each(validate.Nested(lineV))),
			validate.Bind(&p.FromDate, validate.MinLength(10)),
			validate.Bind(&p.ToDate, validate.MaxLength(10)),
			validate.BindOptional(&p.Note, validate.MaxLength(3)),
			validate.Bind(&p.Untagged, validate.Range[int32](0, 9)),
		}
	})
	if calls != 1 {
		t.Fatalf("rule function called %d times at declaration, want 1", calls)
	}

	var names []string
	for _, f := range v.Fields() {
		names = append(names, f.Name+":"+f.Type.String())
	}
	want := []string{
		"name:string", "refs:[]string", "fleets:[]validate_test.line", "fromDate:string", "toDate:string", "note:*string", "Untagged:int32",
	}
	if !slices.Equal(names, want) {
		t.Fatalf("fields = %v, want %v", names, want)
	}

	// Valid value with nil optional pointer passes.
	if errs := v.Validate(place{Name: "n", FromDate: "2026-01-01", ToDate: "2026-01-02"}); len(errs) != 0 {
		t.Fatalf("valid value failed: %v", errs)
	}
	// Valid value with non-nil optional pointer passes.
	if errs := v.Validate(place{Name: "n", FromDate: "2026-01-01", ToDate: "2026-01-02", Note: new("ok")}); len(errs) != 0 {
		t.Fatalf("valid value with note failed: %v", errs)
	}
	// Bad values produce the exact same codes and paths as FieldOf.
	bad := place{
		Name: " ", Refs: []string{"a", "b", "c"}, Fleets: []line{{"x", 1}, {"", 1}}, FromDate: "short",
		ToDate: "far too long a date", Note: new("long"), Untagged: 10,
	}
	got := codes(v.Validate(bad))
	wantCodes := []string{
		"name=NOT_BLANK", "refs=SIZE", "fleets[1].sku=NOT_BLANK", "fromDate=TOO_SHORT", "toDate=TOO_LONG", "note=TOO_LONG", "Untagged=OUT_OF_RANGE",
	}
	if !slices.Equal(got, wantCodes) {
		t.Fatalf("got %v, want %v", got, wantCodes)
	}
	// Callback was never re-invoked per Validate call.
	if calls != 1 {
		t.Fatalf("rule function called %d times after Validate, want 1", calls)
	}
}

func TestForWithAddsComputedField(t *testing.T) {
	t.Parallel()
	v := validate.For(func(p *place) []validate.FieldRule {
		return []validate.FieldRule{
			validate.Bind(&p.Name, validate.NotBlank()),
		}
	}).With(
		validate.Field("fromDate", func(p place) string { return p.FromDate }, validate.MinLength(10)),
	)
	got := codes(v.Validate(place{FromDate: "short"}))
	if want := []string{"name=NOT_BLANK", "fromDate=TOO_SHORT"}; !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestForRefusesInvalidBindings(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name    string
		declare func()
		want    string
	}{
		{"non-struct", func() {
			validate.For(func(s *string) []validate.FieldRule { return []validate.FieldRule{validate.Bind(s)} })
		}, "string is not a struct"},
		{"nil callback", func() {
			validate.For[place](nil)
		}, "is nil"},
		{"nil pointer", func() {
			validate.For(func(*place) []validate.FieldRule { return []validate.FieldRule{validate.Bind[string](nil)} })
		}, "received a nil pointer"},
		{"package variable", func() {
			validate.For(func(*place) []validate.FieldRule { return []validate.FieldRule{validate.Bind(&elsewhere)} })
		}, "does not point to one of its exported fields"},
		{"unexported field", func() {
			validate.For(func(p *place) []validate.FieldRule { return []validate.FieldRule{validate.Bind(&p.private)} })
		}, "does not point to one of its exported fields"},
		{"nil dereference panic", func() {
			validate.For(func(p *place) []validate.FieldRule { return []validate.FieldRule{validate.Bind(&p.Inner.SKU)} })
		}, "panicked on a zero value"},
		{"json dash field", func() {
			validate.For(func(p *place) []validate.FieldRule { return []validate.FieldRule{validate.Bind(&p.Hidden)} })
		}, `tagged json:"-"`},
		{"zero-size field", func() {
			validate.For(func(p *place) []validate.FieldRule { return []validate.FieldRule{validate.Bind(&p.MarkB)} })
		}, "is that of 2 fields (MarkA, MarkB)"},
		{"duplicate field", func() {
			validate.For(func(p *place) []validate.FieldRule {
				return []validate.FieldRule{
					validate.Bind(&p.FromDate, validate.NotBlank()),
					validate.Bind(&p.FromDate, validate.MaxLength(10)),
				}
			})
		}, "is given twice"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			got := panicOf(c.declare)
			if !strings.Contains(got, c.want) {
				t.Fatalf("panic = %q, want substring %q", got, c.want)
			}
		})
	}
}
