package a

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

type holiday struct{ id string }

func (h holiday) ID() string { return h.id }

type goodRepo struct{}

func (goodRepo) Update(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, v usecase.VersionCheck) (int64, error) {
	tag, err := tx.Exec(ctx, "UPDATE holidays SET version = $1 WHERE id = $2 AND client_id = $3 AND version = $4", v.Next, h.id, client.String(), v.Expected)
	return tag.RowsAffected(), err
}

func (goodRepo) Delete(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, v usecase.VersionCheck) (int64, error) {
	tag, err := tx.Exec(ctx, "DELETE FROM holidays WHERE id = $1 AND client_id = $2 AND version = $3", h.id, client.String(), v.Expected)
	return tag.RowsAffected(), err
}

type goodIncrementRepo struct{}

func (goodIncrementRepo) Update(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, v usecase.VersionCheck) (int64, error) {
	tag, err := tx.Exec(ctx, "UPDATE holidays SET version = version + 1 WHERE id = $1 AND client_id = $2 AND version = $3", h.id, client.String(), v.Expected)
	return tag.RowsAffected(), err
}

type goodDelegatedRepo struct{}

func (r goodDelegatedRepo) Update(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, v usecase.VersionCheck) (int64, error) {
	return r.doUpdate(ctx, tx, client, h, v)
}

func (goodDelegatedRepo) doUpdate(ctx context.Context, tx pgx.Tx, _ fw.ClientID, _ holiday, v usecase.VersionCheck) (int64, error) {
	tag, err := tx.Exec(ctx, "UPDATE holidays SET version = $1 WHERE version = $2", v.Next, v.Expected)
	return tag.RowsAffected(), err
}

type refusalRepo struct{}

func (refusalRepo) Delete(_ context.Context, _ pgx.Tx, _ fw.ClientID, _ holiday, _ usecase.VersionCheck) (int64, error) {
	return 0, errors.New("cannot be deleted")
}

type badBlankRepo struct{}

func (badBlankRepo) Update(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, _ usecase.VersionCheck) (int64, error) { // want `Repository\.Update ignores usecase\.VersionCheck`
	tag, err := tx.Exec(ctx, "UPDATE holidays SET id = $1 WHERE client_id = $2", h.id, client.String())
	return tag.RowsAffected(), err
}

func (badBlankRepo) Delete(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, _ usecase.VersionCheck) (int64, error) { // want `Repository\.Delete ignores usecase\.VersionCheck`
	tag, err := tx.Exec(ctx, "DELETE FROM holidays WHERE id = $1 AND client_id = $2", h.id, client.String())
	return tag.RowsAffected(), err
}

type badDiscardRepo struct{}

func (badDiscardRepo) Update(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, v usecase.VersionCheck) (int64, error) { // want `Repository\.Update ignores usecase\.VersionCheck`
	_ = v
	tag, err := tx.Exec(ctx, "UPDATE holidays SET id = $1 WHERE client_id = $2", h.id, client.String())
	return tag.RowsAffected(), err
}

type badNextOnlyRepo struct{}

func (badNextOnlyRepo) Update(ctx context.Context, tx pgx.Tx, client fw.ClientID, h holiday, v usecase.VersionCheck) (int64, error) { // want `Repository\.Update uses VersionCheck\.Next without VersionCheck\.Expected`
	tag, err := tx.Exec(ctx, "UPDATE holidays SET version = $1 WHERE id = $2 AND client_id = $3", v.Next, h.id, client.String())
	return tag.RowsAffected(), err
}
