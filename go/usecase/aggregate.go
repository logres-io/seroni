package usecase

import (
	"context"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// Entity names an aggregate for the audit row: its type ("Order") and id.
type Entity struct {
	Type, ID string
}

// Aggregate is what a plan step writes: any type that names itself for the audit row. The
// aggregate knows nothing of storage; its client and version live in [Fresh] and [Loaded].
type Aggregate interface {
	AuditEntity() Entity
}

// Fresh is an aggregate made in this attempt, for the Context's client: an [Insert] stores it
// at version 1. A Fresh can only be made for the caller's client, so a new aggregate never
// belongs to another client.
type Fresh[A any] struct {
	value  A
	client fw.ClientID
}

// NewFresh wraps a new aggregate for the Context's client. It panics on the zero Context.
func NewFresh[A any](cx fw.Context, a A) Fresh[A] {
	if cx.IsZero() {
		panic("usecase: NewFresh on the zero Context")
	}
	return Fresh[A]{value: a, client: cx.Client()}
}

// Get returns the aggregate.
func (f Fresh[A]) Get() A { return f.value }

// Client returns the client it belongs to.
func (f Fresh[A]) Client() fw.ClientID { return f.client }

// Loaded is an aggregate a repository read, with the client and version of its row: an [Update]
// or [Delete] writes it with WHERE ... AND client_id = ... AND version = ....
type Loaded[A any] struct {
	value   A
	client  fw.ClientID
	version int64
}

// LoadedFrom is for repositories: the aggregate with its row's client and version.
func LoadedFrom[A any](client fw.ClientID, version int64, a A) Loaded[A] {
	return Loaded[A]{value: a, client: client, version: version}
}

// Get returns the aggregate.
func (l Loaded[A]) Get() A { return l.value }

// With returns a loaded aggregate with a new value and the same client and version: the
// changed aggregate to update.
func (l Loaded[A]) With(a A) Loaded[A] {
	l.value = a
	return l
}

// Client returns the row's client.
func (l Loaded[A]) Client() fw.ClientID { return l.client }

// Version returns the row's version.
func (l Loaded[A]) Version() int64 { return l.version }

// RequireVersion fails with a CONFLICT / STALE_AGGREGATE error when the loaded aggregate is not at
// the version the caller read. Use this in human-driven edit commands to prevent lost updates across
// separate read and write requests.
func (l Loaded[A]) RequireVersion(expected int64) error {
	if l.version == expected {
		return nil
	}
	return StaleAggregate(expected, l.version)
}

// RequireOptionalVersion checks expected against the loaded aggregate's version when expected is
// non-nil, and does nothing when expected is nil.
func (l Loaded[A]) RequireOptionalVersion(expected *int64) error {
	if expected == nil {
		return nil
	}
	return l.RequireVersion(*expected)
}

// RequireVersion checks an optional caller-supplied version against an aggregate lookup result, for
// create-or-update commands where a missing record has effective version 0. A nil expected pointer
// performs no check; a mismatch returns a CONFLICT / STALE_AGGREGATE error.
func RequireVersion(expected *int64, found bool, current int64) error {
	if expected == nil {
		return nil
	}
	if !found {
		current = 0
	}
	if *expected == current {
		return nil
	}
	return StaleAggregate(*expected, current)
}

// VersionCheck is what an update or delete matches and writes: WHERE version = Expected, SET
// version = Next. The runner computes it.
type VersionCheck struct {
	Expected, Next int64
}

// Inserter stores a new aggregate at version 1. Any [Repository] implements it.
type Inserter[A any] interface {
	Insert(ctx context.Context, tx *database.Tx, client fw.ClientID, a A) error
}

// Updater writes a loaded aggregate with optimistic locking, matching id, client_id and version,
// and returning the root row's affected row count (0: stale; above 1: a bug). Any [Repository]
// implements it.
type Updater[A any] interface {
	Update(ctx context.Context, tx *database.Tx, client fw.ClientID, a A, v VersionCheck) (int64, error)
}

// Deleter deletes a loaded aggregate with optimistic locking, matching id, client_id and version,
// and returning the root row's affected row count (0: stale; above 1: a bug). Any [Repository]
// implements it.
type Deleter[A any] interface {
	Delete(ctx context.Context, tx *database.Tx, client fw.ClientID, a A, v VersionCheck) (int64, error)
}

// Repository reads and writes one aggregate type with explicit SQL (write-path contract
// section 2). Find filters by client and reads through the connection it is given, never through
// a pool the repository kept: a use case passes on the [database.Conn] its Load or Execute was
// handed (the database instance in a run of its own, so the read is outside the transaction; the
// caller's transaction in a joined run), and a read handler passes the *database.DB. The writes run
// in the attempt's transaction: Insert stores version 1, Update and Delete match id, client_id and
// version and return the root row's row count (0: stale; above 1: a bug). The contract tests in
// package usecasetest check an implementation.
type Repository[A any, I comparable] interface {
	Find(ctx context.Context, db database.Conn, client fw.ClientID, id I) (Loaded[A], bool, error)
	Inserter[A]
	Updater[A]
	Deleter[A]
}
