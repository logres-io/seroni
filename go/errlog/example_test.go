package errlog_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"

	"seroni.logres.io/go/errlog"
)

// withoutTime drops the time, so the example's output is fixed.
func withoutTime(_ []string, a slog.Attr) slog.Attr {
	if a.Key == slog.TimeKey {
		return slog.Attr{}
	}
	return a
}

func Example() {
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{ReplaceAttr: withoutTime}))
	ctx := context.Background()
	err := fmt.Errorf("reading rates.csv: %w", errors.New("unexpected end of file"))

	log.LogAttrs(ctx, slog.LevelError, "import failed", errlog.Attrs(err)...)
	log.ErrorContext(ctx, "import failed", errlog.Args(err)...)
	// Output:
	// level=ERROR msg="import failed" error="reading rates.csv: unexpected end of file" error_type=*errors.errorString
	// level=ERROR msg="import failed" error="reading rates.csv: unexpected end of file" error_type=*errors.errorString
}

// orderError is an application error with fields of its own worth a log key. Implement Fielder
// (LogFields) with codes, names and ids, never a value a caller sent; Origin and Reported are
// optional methods that Attrs, OriginOf and Reported find anywhere in the error chain.
type orderError struct {
	code   string
	origin errlog.Origin
}

func newOrderError(code string) *orderError { return &orderError{code: code, origin: errlog.Here(1)} }

func (e *orderError) Error() string         { return "order " + e.code }
func (e *orderError) Origin() errlog.Origin { return e.origin }
func (e *orderError) Reported() bool        { return true }
func (e *orderError) LogFields() []slog.Attr {
	return []slog.Attr{slog.String(errlog.KeyCode, e.code), slog.String("error", "ignored")}
}

// Attrs adds the fields a Fielder in the chain offers to the text and the Go type, however much
// context was wrapped around it.
func ExampleFielder() {
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{ReplaceAttr: withoutTime}))
	err := fmt.Errorf("closing basket: %w", newOrderError("OUT_OF_STOCK"))

	log.LogAttrs(context.Background(), slog.LevelWarn, "checkout failed", errlog.Attrs(err)...)
	// Output: level=WARN msg="checkout failed" error="closing basket: order OUT_OF_STOCK" error_type=*errlog_test.orderError error_code=OUT_OF_STOCK
}

// Type names the Go type that failed, looking through context added with fmt.Errorf and %w.
func ExampleType() {
	err := fmt.Errorf("loading order 7: %w", os.ErrNotExist)
	fmt.Println(errlog.Type(err), errlog.Type(nil) == "")
	// Output: *errors.errorString true
}

// Here records where an error was made: a constructor calls Here with the number of its own
// frames to skip, so the origin is its caller. OriginOf finds it in a chain.
func ExampleHere() {
	err := fmt.Errorf("placing: %w", newOrderError("DUPLICATE"))
	o := errlog.OriginOf(err)
	fmt.Println(o.Func, o.File, o.IsZero())
	fmt.Println(errlog.OriginOf(errors.New("plain")).IsZero())
	// Output:
	// errlog_test.ExampleHere example_test.go false
	// true
}

// Origin prints as "pkg.Func (file.go:line)".
func ExampleOrigin() {
	o := errlog.Origin{Func: "orders.AddLine", File: "add_line.go", Line: 42}
	fmt.Println(o, errlog.Origin{}.String() == "")
	// Output: orders.AddLine (add_line.go:42) true
}

// Cause gives the fields of a cause that an error keeps out of its own text.
func ExampleCause() {
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{ReplaceAttr: withoutTime}))
	log.LogAttrs(context.Background(), slog.LevelError, "payment failed", errlog.Cause(errors.New("card declined"))...)
	// Output: level=ERROR msg="payment failed" error_cause="card declined" error_cause_type=*errors.errorString
}

// Reported tells the place that catches a failure last whether the framework already logged it, so
// one failure is one ERROR line.
func ExampleReported() {
	err := fmt.Errorf("handling: %w", newOrderError("DUPLICATE"))
	fmt.Println(errlog.Reported(err), errlog.Reported(errors.New("plain")))
	// Output: true false
}
