package usecase

import (
	"context"
	"errors"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// statementStep is a framework module's own statement as a plan step.
type statementStep struct {
	client fw.ClientID
	write  func(ctx context.Context, tx *database.Tx) error
	// subject is what the audit row names when the plan has no aggregate step (named says it is set)
	subject Entity
	named   bool
}

// Statement returns the plan step that runs write in the attempt's transaction, in plan order
// beside the other steps (write-path contract section 7, amendment 2026-12-04): a framework
// module's own row or update that commits with the use case's change, such as a document link's
// row and the revocation of a client's links (doclinks). The step is bound to cx's client: a
// statement made for another client than the run's fails the run as INTERNAL /
// CROSS_CLIENT_WRITE, and one without a function as INTERNAL / INVALID_STATEMENT, both logged as
// bugs. write must touch rows of that client only.
//
// write runs once per attempt. Its error is classified as an aggregate step's: a serialization
// failure or deadlock is a conflict (the attempt runs again, Execute included, so the module makes
// a new step), a unique violation is CONFLICT / UNIQUE_VIOLATION, anything else INTERNAL / PERSIST.
// It is neither an aggregate step (never the audit row's subject, never version-checked) nor an
// append: a plan of events and statements with no aggregate step is allowed.
//
// It is the seam of the framework's modules: an application calls the module (doclinks.Link.Step,
// doclinks.Links.Revoke), never this; its own rows are aggregates ([Insert], [Update], [Delete])
// or appends ([Append]).
func Statement(cx fw.Context, write func(ctx context.Context, tx *database.Tx) error) Step {
	return statementStep{client: cx.Client(), write: write}
}

// StatementNaming is [Statement] for a module whose step is a thing of its own that the audit row
// may name: subject is the audit row's subject when the plan has no aggregate step, wherever
// this step sits among the others (write-path contract section 7). An aggregate step of the
// application always comes first: a use case that saves an order and starts a long run is audited
// as the order, in whichever order the two steps were written. With no aggregate step and no
// naming statement, the subject is the first event's.
//
// The long-run module's start step is the one user (subject: LongRun and the run's id). An append
// may stand beside a naming statement without an aggregate step, since the audit row has its
// subject.
func StatementNaming(cx fw.Context, subject Entity, write func(ctx context.Context, tx *database.Tx) error) Step {
	return statementStep{client: cx.Client(), write: write, subject: subject, named: true}
}

func (statementStep) step()                                  {}
func (statementStep) aggregate() (fw.ClientID, Entity, bool) { return fw.ClientID{}, Entity{}, false }

func (s statementStep) apply(ctx context.Context, tx *database.Tx) (bool, error) {
	if s.write == nil {
		return false, errors.New("usecase.Statement without a function")
	}
	return true, s.write(ctx, tx)
}

// check is step 3 for a statement: a function, made for the run's client.
func (s statementStep) check(cx fw.Context) (code string, err error) {
	switch {
	case s.write == nil:
		return "INVALID_STATEMENT", errors.New("a usecase.Statement without a function")
	case s.client != cx.Client():
		return "CROSS_CLIENT_WRITE", errors.New("a usecase.Statement made for another client")
	case s.named && (s.subject.Type == "" || s.subject.ID == ""):
		return "INVALID_STATEMENT", errors.New("a usecase.StatementNaming without an entity type or id")
	}
	return "", nil
}
