// Package dbtx holds the transaction type of package database. It is internal so that only the
// framework (the use-case runner, a receiver's once) can begin one: applications see the type as
// database.Tx and use its connection, but cannot make one.
package dbtx

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Conn is what runs a statement: the five methods sqlc's generated code asks of its DBTX
// (dbq.New(conn)). A database instance is one (each statement on a connection of the pool) and so
// is a transaction's [Tx.Conn] (every statement on the transaction's connection). It cannot begin,
// commit or roll back.
type Conn interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	SendBatch(ctx context.Context, b *pgx.Batch) pgx.BatchResults
	CopyFrom(ctx context.Context, tableName pgx.Identifier, columnNames []string, rowSrc pgx.CopyFromSource) (int64, error)
}

// Tx is a transaction the framework began. Application code uses Conn inside a plan step; it
// never begins, commits or rolls back.
type Tx struct {
	tx pgx.Tx
	// owner is the transaction's own record of what runs after its commit, when the transaction was
	// begun with [Own]: every Tx made over that transaction shares it.
	owner *owned
	// savepoint says this is a savepoint of a joined run, made by [Savepoint]; after holds what the
	// use cases that joined it want run after the commit, until the runner moves it to the
	// transaction around the savepoint ([TakeAfterCommit]).
	savepoint bool
	after     []func()
}

// New wraps a transaction. Framework use only. Hand application code a transaction begun with
// [Own]: its commit then runs the after-commit functions of the use cases that joined it, and a
// rollback drops them. A transaction begun any other way cannot be joined by a use case
// ([Defers] is false), which is right for one no application code sees (a module's own write).
func New(tx pgx.Tx) *Tx {
	o, _ := tx.(*owned)
	return &Tx{tx: tx, owner: o}
}

// Savepoint wraps a savepoint taken on a transaction, for the run that joined it. Framework use
// only (the use-case runner).
func Savepoint(sp pgx.Tx) *Tx { return &Tx{tx: sp, savepoint: true} }

// Conn returns the transaction's connection, which sqlc's generated code accepts as its DBTX
// (dbq.New(tx.Conn())). It runs statements only: the transaction is the framework's to end.
func (t *Tx) Conn() Conn { return conn{t.tx} }

// conn is the transaction without Begin, Commit and Rollback. It is a type of its own, not the
// pgx.Tx behind the interface, so a type assertion cannot reach them.
type conn struct{ tx pgx.Tx }

func (c conn) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	return c.tx.Exec(ctx, sql, args...)
}

func (c conn) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	return c.tx.Query(ctx, sql, args...)
}

func (c conn) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return c.tx.QueryRow(ctx, sql, args...)
}

func (c conn) SendBatch(ctx context.Context, b *pgx.Batch) pgx.BatchResults {
	return c.tx.SendBatch(ctx, b)
}

func (c conn) CopyFrom(ctx context.Context, tableName pgx.Identifier, columnNames []string, rowSrc pgx.CopyFromSource) (int64, error) {
	return c.tx.CopyFrom(ctx, tableName, columnNames, rowSrc)
}

// Raw returns the pgx transaction. Framework use only: a module that owns the transaction, or the
// runner taking a savepoint on it. It is a function, not a method, so an application (which cannot
// import this package) cannot call it.
func Raw(t *Tx) pgx.Tx { return t.tx }

// Defers reports whether functions given to [AfterCommit] will run: t's transaction was begun with
// [Own], or t is a savepoint the runner made. The runner refuses to join any other transaction,
// since the after-commit work of the joining use case would be lost.
func Defers(t *Tx) bool { return t != nil && (t.owner != nil || t.savepoint) }

// AfterCommit adds fns to what runs once t's transaction is committed. Framework use only (the
// use-case runner, for a joined run's after-commit functions). A function must not panic: the
// runner wraps each one. On a transaction that does not defer ([Defers]) they are dropped.
func AfterCommit(t *Tx, fns ...func()) {
	switch {
	case t.owner != nil:
		t.owner.after = append(t.owner.after, fns...)
	case t.savepoint:
		t.after = append(t.after, fns...)
	}
}

// TakeAfterCommit returns what was added to a savepoint and empties it. Framework use only: the
// runner moves a released savepoint's functions to the transaction around it with this, and a
// savepoint that is rolled back keeps them to itself.
func TakeAfterCommit(t *Tx) []func() {
	fns := t.after
	t.after = nil
	return fns
}

// Owner begins transactions that application code may be handed: the commit of one runs, in the
// order they were added, the after-commit functions of the use cases that joined it, and its
// rollback drops them. It has the Begin and BeginTx that pgx.BeginFunc and pgx.BeginTxFunc ask for.
type Owner struct{ pool *pgxpool.Pool }

// Own returns the [Owner] over pool. Framework use only.
func Own(pool *pgxpool.Pool) Owner { return Owner{pool: pool} }

// Begin begins a transaction with the pool's defaults.
func (o Owner) Begin(ctx context.Context) (pgx.Tx, error) {
	return o.BeginTx(ctx, pgx.TxOptions{})
}

// BeginTx begins a transaction with the options.
func (o Owner) BeginTx(ctx context.Context, opts pgx.TxOptions) (pgx.Tx, error) {
	tx, err := o.pool.BeginTx(ctx, opts)
	if err != nil {
		return nil, err
	}
	return &owned{Tx: tx}, nil
}

// owned is a transaction that knows what to run after its commit.
type owned struct {
	pgx.Tx
	after []func()
}

// Commit commits, then runs the after-commit functions once. A failed commit drops them.
func (o *owned) Commit(ctx context.Context) error {
	fns := o.after
	o.after = nil
	if err := o.Tx.Commit(ctx); err != nil {
		return err
	}
	for _, fn := range fns {
		fn()
	}
	return nil
}

// Rollback rolls back and drops the after-commit functions. After a commit it does nothing, as
// pgx's does.
func (o *owned) Rollback(ctx context.Context) error {
	o.after = nil
	return o.Tx.Rollback(ctx)
}
