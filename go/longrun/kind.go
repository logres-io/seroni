package longrun

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"regexp"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/usecase"
)

// The limits of a kind and their defaults (contract section 4).
const (
	// DefaultMaxActive is how many runs of one kind a client may have queued or running at once.
	DefaultMaxActive = 2
	// DefaultTimeLimit is how long after it was created an unfinished run is failed.
	DefaultTimeLimit = time.Hour
	// MaxTimeLimit is the longest time limit a kind may have.
	MaxTimeLimit = 24 * time.Hour
	// DefaultStepAttempts is how many times in a row one step may fail before the run is failed.
	DefaultStepAttempts = 5
	// MaxProgressDetailBytes is the largest progress detail, in bytes of JSON.
	MaxProgressDetailBytes = 4096
)

var (
	kindName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
	fileName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)
)

// kindSpec is what a kind says without its types.
type kindSpec struct {
	name      string
	maxActive int
	timeLimit time.Duration
	attempts  int
}

func (k *kindSpec) problems() []string {
	var out []string
	if !kindName.MatchString(k.name) {
		out = append(out, fmt.Sprintf("the kind's name %q must match [a-z][a-z0-9-]{0,62}", k.name))
	}
	if k.maxActive < 1 || k.maxActive > 1000 {
		out = append(out, fmt.Sprintf("MaxActive must be 1 to 1000, was %d", k.maxActive))
	}
	if k.timeLimit < time.Minute || k.timeLimit > MaxTimeLimit {
		out = append(out, fmt.Sprintf("TimeLimit must be 1m to 24h, was %s", k.timeLimit))
	}
	if k.attempts < 1 || k.attempts > 20 {
		out = append(out, fmt.Sprintf("StepAttempts must be 1 to 20, was %d", k.attempts))
	}
	return out
}

// Kind is one sort of long-running work, declared once as a package-level value with [NewKind]: its
// name and the three types the work uses. P is the parameters (what a run was asked to do), C the
// checkpoint (where the work is; the zero value before the first step) and R the small result of a
// run that succeeded. Each is stored as JSON. The name is stored on every run, so it is never reused
// for other types.
type Kind[P, C, R any] struct{ spec *kindSpec }

// Name returns the kind's name.
func (k Kind[P, C, R]) Name() string {
	if k.spec == nil {
		return ""
	}
	return k.spec.name
}

// KindOption sets a limit of a kind.
type KindOption func(*kindSpec)

// MaxActive sets how many runs of the kind one client may have queued or running at once (1 to
// 1000; default [DefaultMaxActive]). A start over the limit fails the use case with BUSINESS_RULE /
// LONG_RUN_LIMIT.
func MaxActive(n int) KindOption { return func(k *kindSpec) { k.maxActive = n } }

// TimeLimit sets how long after it was created a run that has not finished is failed with TIMED_OUT
// (1 minute to [MaxTimeLimit]; default [DefaultTimeLimit]).
func TimeLimit(d time.Duration) KindOption { return func(k *kindSpec) { k.timeLimit = d } }

// StepAttempts sets how many times in a row one step may fail (return an error or panic) before the
// run is failed with STEP_FAILED (1 to 20; default [DefaultStepAttempts]).
func StepAttempts(n int) KindOption { return func(k *kindSpec) { k.attempts = n } }

// NewKind declares a kind. It never fails, so a package-level variable never fails initialisation:
// a name or a limit that breaks a rule is reported by [Handle], as a start-up problem.
func NewKind[P, C, R any](name string, opts ...KindOption) Kind[P, C, R] {
	spec := &kindSpec{name: name, maxActive: DefaultMaxActive, timeLimit: DefaultTimeLimit, attempts: DefaultStepAttempts}
	for _, o := range opts {
		o(spec)
	}
	return Kind[P, C, R]{spec: spec}
}

// Progress is how far a run is: a count done and the whole (0 when the whole is unknown), and an
// optional detail of the application's own, which must marshal to a JSON object of at most
// [MaxProgressDetailBytes]. It is stored on the record and shown by the read route; a push carries
// the two counts only.
type Progress struct {
	Done, Total int64
	Detail      any
}

// Object is the large result of a run: a value the step wrote to an object store with the store's
// own Put or PutObject. Store is the store's name, Key the key ([ObjectKey] proposes one),
// ContentType its media type ("" for the store's default), FileName the name a download is given
// ([A-Za-z0-9][A-Za-z0-9._-]{0,99}; "" for none) and Bytes its size.
type Object struct {
	Store, Key, ContentType, FileName string
	Bytes                             int64
}

// ObjectKey is the key the module proposes for a run's result object:
// long-runs/{client}/{run}/{fileName}, where client is the run's client (the step's Context). A
// step that is repeated writes the same key, so the write is safe to repeat. The client segment is
// what lets the client lifecycle's purge find a client's result objects by [ObjectPrefix] after
// their records are gone (contract section 11). The key is stored on the record, so an object
// written under another key (long-runs/{run}/{fileName} before 2026-12-04) is still read.
func ObjectKey(client fw.ClientID, run, fileName string) string {
	return ObjectPrefix(client) + run + "/" + fileName
}

// ObjectPrefix is the prefix of every key [ObjectKey] gives for client: long-runs/{client}/. It
// ends with "/", so the prefix of client c1 is not a prefix of client c10's keys.
func ObjectPrefix(client fw.ClientID) string { return "long-runs/" + client.String() + "/" }

func (o Object) check() error {
	if o.Store == "" {
		return errors.New("a result object needs the name of its store")
	}
	if err := objectstore.CheckKey(o.Key); err != nil {
		return err
	}
	if err := objectstore.CheckContentType(o.ContentType); err != nil {
		return err
	}
	if o.FileName != "" && !fileName.MatchString(o.FileName) {
		return errors.New("a result object's file name must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}")
	}
	if o.Bytes < 0 {
		return errors.New("a result object's size cannot be negative")
	}
	return nil
}

// Step is what a step function is given: the run's parameters, the checkpoint the step before left
// (the zero value for the first step), and the open transaction of this step.
//
// What the step writes through Tx (directly with Tx.Conn(), or by a use case joined to it with
// usecase.Defined.RunJoined) commits with the checkpoint or not at all. Anything it does outside
// that transaction, an object-store write or an HTTP call, can happen again when the step is
// repeated, and must be safe to repeat. The step never commits or rolls back Tx.
type Step[P, C, R any] struct {
	// Run is the run's id.
	Run string
	// Params is what the run was asked to do.
	Params P
	// Checkpoint is where the work is: what the step before returned with Continue.
	Checkpoint C
	// Number is how many steps have committed: 0 for the first step.
	Number int
	// Attempt is 1, or more when this step failed before.
	Attempt int
	// StartedBy is the principal that started the run; the zero id when none did. It is a fact
	// about the run: the step runs with the delivery's Context, the application's service principal.
	StartedBy fw.PrincipalID
	// Tx is the step's transaction.
	Tx *database.Tx
}

type outcomeKind int

const (
	outcomeContinue outcomeKind = iota + 1
	outcomeDone
	outcomeFail
)

// Outcome is what a step decided: made by [Step.Continue], [Step.Done], [Step.DoneWithObject] or
// [Step.Fail]. The zero Outcome is none, and a step that returns it without an error has failed.
type Outcome[C, R any] struct {
	kind          outcomeKind
	checkpoint    C
	progress      Progress
	result        R
	object        *Object
	code, message string
}

// Continue says there is more to do: next is the checkpoint the next step starts from, p how far
// the run is. The step's transaction commits.
func (s *Step[P, C, R]) Continue(next C, p Progress) Outcome[C, R] {
	return Outcome[C, R]{kind: outcomeContinue, checkpoint: next, progress: p}
}

// Done ends the run as SUCCEEDED with its result. The step's transaction commits.
func (s *Step[P, C, R]) Done(result R) Outcome[C, R] {
	return Outcome[C, R]{kind: outcomeDone, result: result}
}

// DoneWithObject ends the run as SUCCEEDED with its result and a large result in an object store,
// which the step has already written.
func (s *Step[P, C, R]) DoneWithObject(result R, o Object) Outcome[C, R] {
	return Outcome[C, R]{kind: outcomeDone, result: result, object: &o}
}

// Fail ends the run as FAILED for good, with a code and a message written for the person who reads
// the run. The step's transaction commits: what the step wrote before deciding stays. For a failure
// that may pass (a service that does not answer), return an error instead: the step is tried again.
func (s *Step[P, C, R]) Fail(code usecase.ErrorCode, message string) Outcome[C, R] {
	return Outcome[C, R]{kind: outcomeFail, code: code.String(), message: message}
}

// StepFunc is the work of a kind: one bounded step. It returns what it decided, or an error for a
// failure that may pass, which rolls the step's transaction back and has the step tried again after
// a wait, up to the kind's [StepAttempts]. cx is the delivery's Context: the run's client and the
// application's service principal. Keep a step short (a second or two): a delivery lasts the
// delivery budget plus one step, and must end before the receiver's dispatch timeout.
type StepFunc[P, C, R any] func(ctx context.Context, cx fw.Context, s *Step[P, C, R]) (Outcome[C, R], error)

// work is a kind's step function with its types erased.
type work struct {
	spec *kindSpec
	run  func(ctx context.Context, cx fw.Context, in stepInput) (stepOutput, error)
}

type stepInput struct {
	rec *record
	tx  *database.Tx
}

// stepOutput is an outcome with its values encoded.
type stepOutput struct {
	kind          outcomeKind
	checkpoint    string
	progress      Progress
	detail        *string
	result        string
	object        *Object
	code, message string
}

// fatalError ends a run as FAILED with a framework code: a stored value that no longer decodes, or
// an outcome the step may not return. It is a programming error or a broken deployment, never
// retried.
type fatalError struct {
	code  string
	cause error
}

func (e *fatalError) Error() string { return e.code + ": " + e.cause.Error() }
func (e *fatalError) Unwrap() error { return e.cause }

func fatal(code string, cause error) error { return &fatalError{code: code, cause: cause} }

// The codes the framework writes in a failed run's error (contract section 7).
const (
	CodeStepFailed         = "STEP_FAILED"
	CodeTimedOut           = "TIMED_OUT"
	CodeParamsInvalid      = "PARAMS_INVALID"
	CodeCheckpointInvalid  = "CHECKPOINT_INVALID"
	CodeCheckpointTooLarge = "CHECKPOINT_TOO_LARGE"
	CodeResultTooLarge     = "RESULT_TOO_LARGE"
	CodeProgressInvalid    = "PROGRESS_INVALID"
	CodeResultInvalid      = "RESULT_INVALID"
)

// erase wraps a typed step function: it decodes the record's parameters and checkpoint, calls the
// step and encodes what it returned.
func erase[P, C, R any](k Kind[P, C, R], step StepFunc[P, C, R], limits limits) *work {
	return &work{spec: k.spec, run: func(ctx context.Context, cx fw.Context, in stepInput) (stepOutput, error) {
		s := &Step[P, C, R]{
			Run: in.rec.id, Number: in.rec.steps, Attempt: in.rec.stepFailures + 1, Tx: in.tx,
		}
		if in.rec.principal != "" {
			if p, err := fw.ParsePrincipalID(in.rec.principal); err == nil {
				s.StartedBy = p
			}
		}
		if err := json.Unmarshal([]byte(in.rec.params), &s.Params); err != nil {
			return stepOutput{}, fatal(CodeParamsInvalid, err)
		}
		if in.rec.checkpoint != nil {
			if err := json.Unmarshal([]byte(*in.rec.checkpoint), &s.Checkpoint); err != nil {
				return stepOutput{}, fatal(CodeCheckpointInvalid, err)
			}
		}
		out, err := step(ctx, cx, s)
		if err != nil {
			return stepOutput{}, err
		}
		return encodeOutcome(out, limits)
	}}
}

func encodeOutcome[C, R any](out Outcome[C, R], limits limits) (stepOutput, error) {
	res := stepOutput{kind: out.kind, code: out.code, message: out.message}
	switch out.kind {
	case outcomeContinue:
		text, err := encode(out.checkpoint)
		if err != nil {
			return stepOutput{}, fatal(CodeCheckpointInvalid, err)
		}
		if len(text) > limits.maxCheckpoint {
			return stepOutput{}, fatal(CodeCheckpointTooLarge, fmt.Errorf("the checkpoint is %d bytes, more than %d (longrun.max-checkpoint-bytes)", len(text), limits.maxCheckpoint))
		}
		res.checkpoint = text
		p := out.progress
		if p.Done < 0 || p.Total < 0 {
			return stepOutput{}, fatal(CodeProgressInvalid, errors.New("a progress count cannot be negative"))
		}
		if p.Detail != nil {
			detail, err := encodeObject(p.Detail, MaxProgressDetailBytes)
			if err != nil {
				return stepOutput{}, fatal(CodeProgressInvalid, err)
			}
			res.detail = &detail
		}
		res.progress = Progress{Done: p.Done, Total: p.Total}
	case outcomeDone:
		text, err := encode(out.result)
		if err != nil {
			return stepOutput{}, fatal(CodeResultInvalid, err)
		}
		if len(text) > limits.maxResult {
			return stepOutput{}, fatal(CodeResultTooLarge, fmt.Errorf("the result is %d bytes, more than %d (longrun.max-result-bytes)", len(text), limits.maxResult))
		}
		res.result = text
		if out.object != nil {
			if err := out.object.check(); err != nil {
				return stepOutput{}, fatal(CodeResultInvalid, err)
			}
			res.object = out.object
		}
	case outcomeFail:
		if out.code == "" {
			return stepOutput{}, errors.New("the step failed the run without a code (use usecase.MustErrorCode)")
		}
	default:
		return stepOutput{}, errors.New("the step returned no outcome and no error")
	}
	return res, nil
}

// encode marshals a stored value, map keys sorted so that a value is written the same way twice.
func encode(v any) (string, error) {
	b, err := json.Marshal(v, json.Deterministic(true))
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// encodeObject marshals a value that must be a JSON object of at most limit bytes.
func encodeObject(v any, limit int) (string, error) {
	text, err := encode(v)
	if err != nil {
		return "", err
	}
	if len(text) == 0 || text[0] != '{' {
		return "", errors.New("the progress detail must be a JSON object")
	}
	if len(text) > limit {
		return "", fmt.Errorf("the progress detail is %d bytes, more than %d", len(text), limit)
	}
	return text, nil
}
