// Package errlog describes an error on a log line (tracing contract section 9, rule 7): its text,
// the Go type that failed, and the fields the error itself offers, such as a code, a kind and
// where it was made. The framework uses it wherever it logs a failure, so a failed request, use
// case, delivery and loop run read the same; an application uses it for its own lines:
//
//	log.LogAttrs(ctx, slog.LevelError, "import failed", errlog.Attrs(err)...)
//
// It has no dependencies, so every package of the framework may import it.
package errlog

import (
	"errors"
	"fmt"
	"log/slog"
	"path"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
)

// The keys [Attrs] writes. A [Fielder] adds its own; the framework's errors add [KeyCode],
// [KeyKind], [KeyOrigin] and, for a cause, [KeyCause] and [KeyCauseType]; a [PanicError] adds [KeyStack].
const (
	KeyError     = "error"
	KeyType      = "error_type"
	KeyCode      = "error_code"
	KeyKind      = "error_kind"
	KeyOrigin    = "error_origin"
	KeyCause     = "error_cause"
	KeyCauseType = "error_cause_type"
	KeyStack     = "stack"
)

// Fielder is an error that has fields worth their own keys on a log line. *usecase.Error and
// *httpfw.Error are ones; an application's error type may be too. The fields must be safe to log:
// codes, names and ids, never a message's details or a value a caller sent.
type Fielder interface {
	error
	LogFields() []slog.Attr
}

// Origin is where an error was made: the function and the line that called its constructor.
type Origin struct {
	// Func is the function, with its package's last element: orders.AddLineUseCase.Execute.
	Func string
	// File is the file's base name.
	File string
	// Line is the line in File.
	Line int
}

// Here returns the origin skip frames above its caller: Here(0) is the function that calls Here,
// Here(1) that function's caller. A constructor of an error type calls it with the number of its
// own frames to skip. The zero Origin is returned when the frame cannot be read.
func Here(skip int) Origin {
	var pcs [1]uintptr
	if runtime.Callers(skip+2, pcs[:]) == 0 {
		return Origin{}
	}
	frame, _ := runtime.CallersFrames(pcs[:]).Next()
	if frame.Function == "" {
		return Origin{}
	}
	fn := frame.Function
	if i := strings.LastIndexByte(fn, '/'); i >= 0 {
		fn = fn[i+1:]
	}
	return Origin{Func: fn, File: path.Base(strings.ReplaceAll(frame.File, `\`, "/")), Line: frame.Line}
}

// OriginOf returns where err, or the first error in its chain that says (a method Origin()
// Origin), was made. The zero Origin when none does.
func OriginOf(err error) Origin {
	o, ok := errors.AsType[interface {
		error
		Origin() Origin
	}](err)
	if !ok {
		return Origin{}
	}
	return o.Origin()
}

// IsZero reports whether o is the zero Origin (not recorded).
func (o Origin) IsZero() bool { return o.Func == "" }

// String returns "pkg.Func (file.go:12)", or "" for the zero Origin.
func (o Origin) String() string {
	if o.IsZero() {
		return ""
	}
	return o.Func + " (" + o.File + ":" + strconv.Itoa(o.Line) + ")"
}

// Type returns the Go type of the error that failed: the first error in err's chain that is not
// context added with fmt.Errorf and %w, so "loading order 7: %w" around a *pgconn.PgError is a
// *pgconn.PgError. It returns "" for a nil error.
func Type(err error) string {
	for err != nil {
		t := fmt.Sprintf("%T", err)
		if t != "*fmt.wrapError" {
			return t
		}
		err = errors.Unwrap(err)
	}
	return ""
}

// Attrs returns the fields that describe err on a log line: [KeyError] (the whole text, context
// included), [KeyType] ([Type]) and the fields of the first [Fielder] in the chain. A field a
// Fielder gives under one of the first two keys is left out. Nil for a nil error.
func Attrs(err error) []slog.Attr {
	if err == nil {
		return nil
	}
	attrs := []slog.Attr{slog.String(KeyError, err.Error()), slog.String(KeyType, Type(err))}
	if f, ok := errors.AsType[Fielder](err); ok {
		for _, a := range f.LogFields() {
			if a.Key != KeyError && a.Key != KeyType && a.Key != "" {
				attrs = append(attrs, a)
			}
		}
	}
	return attrs
}

// Args is [Attrs] for the logger methods that take ...any: log.ErrorContext(ctx, "msg",
// errlog.Args(err)...).
func Args(err error) []any {
	attrs := Attrs(err)
	out := make([]any, len(attrs))
	for i, a := range attrs {
		out[i] = a
	}
	return out
}

// Cause returns the fields of an error's cause: [KeyCause] (its text) and [KeyCauseType]. A
// [Fielder] that keeps a cause out of its own text adds them to its fields. Nil for a nil cause.
func Cause(cause error) []slog.Attr {
	if cause == nil {
		return nil
	}
	return []slog.Attr{slog.String(KeyCause, cause.Error()), slog.String(KeyCauseType, Type(cause))}
}

// Reported reports whether err, or an error it wraps, says the framework already logged it
// (an error with a method Reported() bool that returns true). The place that catches a failure
// last, such as the HTTP error mapping, asks before logging it, so one failure is one ERROR line.
func Reported(err error) bool {
	r, ok := errors.AsType[interface {
		error
		Reported() bool
	}](err)
	return ok && r.Reported()
}

// PanicError is a panic that was recovered and turned into an error, with the stack it happened
// on: once the recovering function has returned nothing else can tell where that was. Make one with
// [Recovered].
//
// It does not unwrap to a panic value that is an error: a panic is a defect, and a caller that
// looks for a certain error must not take it for that outcome.
type PanicError struct {
	// Value is what was given to panic.
	Value any
	// Stack is the goroutine's stack from the recovering function down to the panic.
	Stack string
}

// Recovered makes the error of a panic. Call it in the deferred function that called recover,
// where the stack still holds the frames of the panic:
//
//	defer func() {
//		if p := recover(); p != nil {
//			err = fmt.Errorf("the importer %w", errlog.Recovered(p))
//		}
//	}()
func Recovered(p any) *PanicError { return &PanicError{Value: p, Stack: string(debug.Stack())} }

// Error returns "panicked: " and the value, to stand behind the name of what panicked.
func (e *PanicError) Error() string { return fmt.Sprintf("panicked: %v", e.Value) }

// LogFields gives the stack to the log line ([Attrs]). It is never part of the error's text, which
// may be stored or sent.
func (e *PanicError) LogFields() []slog.Attr { return []slog.Attr{slog.String(KeyStack, e.Stack)} }
