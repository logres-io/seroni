package usecase

import (
	"errors"
	"fmt"
	"strings"
)

// JobType is a dispatch job's code bound to the type of its payload, declared once as a
// package-level value next to the payload type (write-path contract section 7b):
//
//	var BillingExport = usecase.MustJobType[InvoiceExport]("orders:billing:export")
//
// The sender makes the job with [JobType.Job] and the receiver registers its handler with the same
// value (logres.OnJob), so a misspelt code or a payload of another type is a compile error, not a
// delivery that fails. The payload is T as JSON. A job whose code is built at run time, or whose
// payload is not JSON, is made with [NewDispatchJob].
type JobType[T any] struct{ code string }

// AnyJobType is a [JobType] of any payload type: what a list of job types holds (the Logres
// module's Definitions.JobTypes). Only a JobType implements it.
type AnyJobType interface {
	// Code returns the job type's code.
	Code() string
	// PayloadType returns the Go type of the payload, as %T prints it.
	PayloadType() string
	jobType()
}

// ErrInvalidJobType wraps every refused job type code.
var ErrInvalidJobType = errors.New("invalid job type")

// ErrZeroJobType is the answer of a zero JobType (a variable that was never declared).
var ErrZeroJobType = errors.New("the zero JobType: declare it with usecase.MustJobType or usecase.NewJobType")

// NewJobType declares a job type, checking its code: {application}:{name}, the application
// [a-z][a-z0-9-]* and then one or more segments of [A-Za-z0-9._-] separated by ':', at most 255
// characters. That is a code the dispatch job builder accepts and an exact code a receiver can
// register (never a pattern). A refused code is an error that wraps [ErrInvalidJobType].
func NewJobType[T any](code string) (JobType[T], error) {
	if err := checkJobCode(code); err != nil {
		return JobType[T]{}, err
	}
	return JobType[T]{code: code}, nil
}

// MustJobType is [NewJobType] for a literal in a package-level declaration; it panics on a refused
// code. The seronivet analyzer reports a bad literal, and an argument that is not a constant, when
// the code is vetted (make vet), so the panic is not reached at start-up.
func MustJobType[T any](code string) JobType[T] {
	t, err := NewJobType[T](code)
	if err != nil {
		panic(err)
	}
	return t
}

// Code returns the job type's code ("" for the zero JobType).
func (t JobType[T]) Code() string { return t.code }

// IsZero reports whether t is the zero JobType.
func (t JobType[T]) IsZero() bool { return t.code == "" }

// PayloadType returns the Go type of the payload, as %T prints it (for a list of job types and the
// start-up problems that name one).
func (t JobType[T]) PayloadType() string { return fmt.Sprintf("%T", *new(T)) }

func (JobType[T]) jobType() {}

// Job makes a dispatch job of this type: its code, the payload as JSON (as [JSONPayload] writes it),
// and the options, which are the [JobOption]s of [NewDispatchJob] and are checked the same way. The
// job, and so the outbox row, is the one NewDispatchJob(code, targetURL, JSONPayload(payload),
// opts...) makes. [JSONPayload] and [TextPayload] are refused among the options: the payload is the
// argument. A zero JobType is [ErrZeroJobType].
func (t JobType[T]) Job(targetURL string, payload T, opts ...JobOption) (DispatchJob, error) {
	if t.IsZero() {
		return DispatchJob{}, ErrZeroJobType
	}
	j := newDispatchJob(t.code, targetURL)
	for _, o := range opts {
		o(&j)
	}
	if j.payloadSet {
		return DispatchJob{}, fmt.Errorf("job type %s: JSONPayload and TextPayload cannot be given to Job, whose payload is its argument", t.code)
	}
	JSONPayload(payload)(&j)
	return j.finish()
}

func checkJobCode(code string) error {
	refuse := func() error {
		return fmt.Errorf("%w: %q must be {application}:{name}, the application [a-z][a-z0-9-]* and then one or more segments of [A-Za-z0-9._-] separated by ':', at most %d characters",
			ErrInvalidJobType, code, textMax)
	}
	if len(code) > textMax {
		return refuse()
	}
	app, rest, ok := strings.Cut(code, ":")
	if !ok || !isSlug(app) {
		return refuse()
	}
	for seg := range strings.SplitSeq(rest, ":") {
		if !isJobSegment(seg) {
			return refuse()
		}
	}
	return nil
}

// isJobSegment matches [A-Za-z0-9._-]+, a segment of a receiver's exact code.
func isJobSegment(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		c := s[i]
		ok := (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}
