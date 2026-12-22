package errlog_test

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"seroni.logres.io/go/errlog"
)

type coded struct {
	code     string
	origin   errlog.Origin
	cause    error
	reported bool
}

func (c *coded) Error() string         { return "CODED " + c.code }
func (c *coded) Origin() errlog.Origin { return c.origin }
func (c *coded) Unwrap() error         { return c.cause }
func (c *coded) Reported() bool        { return c.reported }
func (c *coded) LogFields() []slog.Attr {
	attrs := []slog.Attr{
		slog.String(errlog.KeyCode, c.code),
		slog.String(errlog.KeyOrigin, c.origin.String()),
		slog.String(errlog.KeyError, "a Fielder must not replace the text"),
	}
	return append(attrs, errlog.Cause(c.cause)...)
}

func newCoded(code string) *coded { return &coded{code: code, origin: errlog.Here(1)} }

func fields(err error) map[string]string {
	m := map[string]string{}
	for _, a := range errlog.Attrs(err) {
		m[a.Key] = a.Value.String()
	}
	return m
}

func TestHereNamesTheCallingFunctionAndLine(t *testing.T) {
	o := errlog.Here(0)
	if o.Func != "errlog_test.TestHereNamesTheCallingFunctionAndLine" || o.File != "errlog_test.go" || o.Line == 0 {
		t.Fatalf("origin = %+v", o)
	}
	if got := o.String(); !strings.HasPrefix(got, "errlog_test.TestHereNamesTheCallingFunctionAndLine (errlog_test.go:") {
		t.Fatalf("String() = %q", got)
	}
	if (errlog.Origin{}).String() != "" || !(errlog.Origin{}).IsZero() || o.IsZero() {
		t.Fatal("the zero Origin is empty and a read one is not")
	}
}

func TestAConstructorSkipsItsOwnFrame(t *testing.T) {
	e := newCoded("X")
	if e.origin.Func != "errlog_test.TestAConstructorSkipsItsOwnFrame" {
		t.Fatalf("origin = %+v, want the constructor's caller", e.origin)
	}
}

func TestOriginOfLooksThroughContext(t *testing.T) {
	e := newCoded("X")
	if got := errlog.OriginOf(fmt.Errorf("ctx: %w", e)); got != e.origin || got.IsZero() {
		t.Fatalf("OriginOf = %+v, want %+v", got, e.origin)
	}
	if !errlog.OriginOf(errors.New("plain")).IsZero() || !errlog.OriginOf(nil).IsZero() {
		t.Fatal("an error that does not say has the zero Origin")
	}
}

func TestTypeLooksBeneathContext(t *testing.T) {
	base := newCoded("X")
	wrapped := fmt.Errorf("loading order 7: %w", fmt.Errorf("reading the row: %w", base))
	if got := errlog.Type(wrapped); got != "*errlog_test.coded" {
		t.Fatalf("Type = %q", got)
	}
	if got := errlog.Type(errors.New("plain")); got != "*errors.errorString" {
		t.Fatalf("Type of a plain error = %q", got)
	}
	if errlog.Type(nil) != "" {
		t.Fatal("Type(nil) is empty")
	}
}

func TestAttrsCarryTheTextTheTypeAndTheFieldersFields(t *testing.T) {
	cause := errors.New("connection refused")
	base := newCoded("ORDER_NOT_OPEN")
	base.cause = cause
	got := fields(fmt.Errorf("cancelling: %w", base))
	want := map[string]string{
		errlog.KeyError:     "cancelling: CODED ORDER_NOT_OPEN",
		errlog.KeyType:      "*errlog_test.coded",
		errlog.KeyCode:      "ORDER_NOT_OPEN",
		errlog.KeyOrigin:    base.origin.String(),
		errlog.KeyCause:     "connection refused",
		errlog.KeyCauseType: "*errors.errorString",
	}
	if len(got) != len(want) {
		t.Fatalf("fields = %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
}

func TestAPlainErrorHasItsTextAndType(t *testing.T) {
	got := fields(errors.New("boom"))
	if len(got) != 2 || got[errlog.KeyError] != "boom" || got[errlog.KeyType] != "*errors.errorString" {
		t.Fatalf("fields = %v", got)
	}
	if errlog.Attrs(nil) != nil || len(errlog.Args(nil)) != 0 || errlog.Cause(nil) != nil {
		t.Fatal("a nil error has no fields")
	}
	if len(errlog.Args(errors.New("boom"))) != 2 {
		t.Fatal("Args is Attrs as ...any")
	}
}

func TestReportedLooksThroughContext(t *testing.T) {
	e := newCoded("X")
	if errlog.Reported(e) || errlog.Reported(errors.New("plain")) || errlog.Reported(nil) {
		t.Fatal("not reported")
	}
	e.reported = true
	if !errlog.Reported(fmt.Errorf("ctx: %w", e)) {
		t.Fatal("a wrapped reported error is reported")
	}
}

func blowUp() { panic(errors.New("card table is gone")) }

func TestARecoveredPanicKeepsItsStack(t *testing.T) {
	var err error
	func() {
		defer func() {
			if p := recover(); p != nil {
				err = fmt.Errorf("the payment %w", errlog.Recovered(p))
			}
		}()
		blowUp()
	}()
	if err == nil {
		t.Fatal("no error")
	}
	got := fields(err)
	if got[errlog.KeyError] != "the payment panicked: card table is gone" || got[errlog.KeyType] != "*errlog.PanicError" {
		t.Fatalf("fields = %v", got)
	}
	if !strings.Contains(got[errlog.KeyStack], "errlog_test.blowUp") {
		t.Fatalf("the stack does not name the function that panicked:\n%s", got[errlog.KeyStack])
	}
	if strings.Contains(err.Error(), "goroutine") {
		t.Fatal("the stack is no part of the text")
	}
}

func TestAPanicWithAnErrorIsNotThatError(t *testing.T) {
	sentinel := errors.New("not found")
	if errors.Is(errlog.Recovered(sentinel), sentinel) {
		t.Fatal("a caller that looks for the error must not take the panic for that outcome")
	}
}
