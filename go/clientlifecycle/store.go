package clientlifecycle

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// TableName is the registry; PurgesTable the proofs.
const (
	TableName   = "fw_clients"
	PurgesTable = "fw_client_purges"
)

const columns = `client_id, platform_id, state, version, platform_entitled, platform_status, platform_revision,
	platform_checked_at, first_seen_at, onboarded_at, suspended_at, resumed_at, offboarding_id,
	offboarding_announced_at, offboard_date, purge_at, date_confirmed_by, exported_at, export_run_id,
	latest_export_run_id, purge_forced_by, purge_started_at, key_destroyed_at, purged_at, run_id,
	run_transition, pending_transition, failure_code, failure_at, failures, created_at, updated_at`

const (
	selectOne    = `SELECT ` + columns + ` FROM fw_clients WHERE client_id = $1`
	selectLocked = selectOne + ` FOR UPDATE`
	selectAll    = `SELECT ` + columns + ` FROM fw_clients ORDER BY client_id`
	selectActive = `SELECT client_id FROM fw_clients WHERE state = 'ACTIVE' ORDER BY client_id`
	insertRow    = `INSERT INTO fw_clients (` + columns + `) VALUES
	($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23,
	 $24, $25, $26, $27, $28, $29, $30, $31)`
	updateRow = `UPDATE fw_clients SET platform_id = $2, state = $3, version = $32, platform_entitled = $4,
	platform_status = $5, platform_revision = $6, platform_checked_at = $7, first_seen_at = $8, onboarded_at = $9,
	suspended_at = $10, resumed_at = $11, offboarding_id = $12, offboarding_announced_at = $13, offboard_date = $14,
	purge_at = $15, date_confirmed_by = $16, exported_at = $17, export_run_id = $18, latest_export_run_id = $19,
	purge_forced_by = $20, purge_started_at = $21, key_destroyed_at = $22, purged_at = $23, run_id = $24,
	run_transition = $25, pending_transition = $26, failure_code = $27, failure_at = $28, failures = $29,
	created_at = $30, updated_at = $31
	WHERE client_id = $1 AND version = $33`
)

type scanner interface{ Scan(dest ...any) error }

func scanClient(s scanner) (Client, int64, error) {
	var (
		c                                                     Client
		code, state                                           string
		version                                               int64
		onboarded, suspended, resumed, announced, date, purge *time.Time
		exported, purgeStarted, keyDestroyed, purged, failAt  *time.Time
		offboardingID, confirmedBy, exportRun, latestExport   *string
		forcedBy, runID, runTransition, pending, failCode     *string
	)
	err := s.Scan(&code, &c.PlatformID, &state, &version, &c.PlatformEntitled, &c.PlatformStatus, &c.PlatformRevision,
		&c.PlatformCheckedAt, &c.FirstSeenAt, &onboarded, &suspended, &resumed, &offboardingID,
		&announced, &date, &purge, &confirmedBy, &exported, &exportRun,
		&latestExport, &forcedBy, &purgeStarted, &keyDestroyed, &purged, &runID,
		&runTransition, &pending, &failCode, &failAt, &c.Failures, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		return Client{}, 0, err
	}
	if c.Code, err = fw.ParseClientID(code); err != nil {
		return Client{}, 0, fmt.Errorf("clientlifecycle: a row of fw_clients has a client code fw cannot hold: %w", err)
	}
	c.State = State(state)
	for dst, src := range map[*time.Time]*time.Time{
		&c.OnboardedAt: onboarded, &c.SuspendedAt: suspended, &c.ResumedAt: resumed,
		&c.OffboardingAnnouncedAt: announced, &c.OffboardDate: date, &c.PurgeAt: purge, &c.ExportedAt: exported,
		&c.PurgeStartedAt: purgeStarted, &c.KeyDestroyedAt: keyDestroyed, &c.PurgedAt: purged, &c.FailureAt: failAt,
	} {
		if src != nil {
			*dst = src.UTC()
		}
	}
	for dst, src := range map[*string]*string{
		&c.OffboardingID: offboardingID, &c.DateConfirmedBy: confirmedBy, &c.ExportRunID: exportRun,
		&c.LatestExportRunID: latestExport, &c.PurgeForcedBy: forcedBy, &c.RunID: runID,
		&c.RunTransition: runTransition, &c.PendingTransition: pending, &c.FailureCode: failCode,
	} {
		if src != nil {
			*dst = *src
		}
	}
	c.PlatformCheckedAt, c.FirstSeenAt = c.PlatformCheckedAt.UTC(), c.FirstSeenAt.UTC()
	c.CreatedAt, c.UpdatedAt = c.CreatedAt.UTC(), c.UpdatedAt.UTC()
	return c, version, nil
}

func when(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func text(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// values are the 31 column values of a row, after the code, in the order of insertRow.
func values(c Client) []any {
	return []any{
		c.Code.String(), c.PlatformID, string(c.State), c.PlatformEntitled, c.PlatformStatus, c.PlatformRevision,
		c.PlatformCheckedAt, c.FirstSeenAt, when(c.OnboardedAt), when(c.SuspendedAt), when(c.ResumedAt),
		text(c.OffboardingID), when(c.OffboardingAnnouncedAt), when(c.OffboardDate), when(c.PurgeAt),
		text(c.DateConfirmedBy), when(c.ExportedAt), text(c.ExportRunID), text(c.LatestExportRunID),
		text(c.PurgeForcedBy), when(c.PurgeStartedAt), when(c.KeyDestroyedAt), when(c.PurgedAt), text(c.RunID),
		text(c.RunTransition), text(c.PendingTransition), text(c.FailureCode), when(c.FailureAt), c.Failures,
		c.CreatedAt, c.UpdatedAt,
	}
}

// repo is the registry row as an aggregate of the write path: one row per client, keyed by the
// client's code, which is also the row's client.
type repo struct{}

var (
	_ usecase.Inserter[Client] = repo{}
	_ usecase.Updater[Client]  = repo{}
)

func (repo) Find(ctx context.Context, db *database.DB, client fw.ClientID, id fw.ClientID) (usecase.Loaded[Client], bool, error) {
	if client != id {
		return usecase.Loaded[Client]{}, false, nil
	}
	c, version, err := scanClient(db.Pool().QueryRow(ctx, selectOne, id.String()))
	if errors.Is(err, pgx.ErrNoRows) {
		return usecase.Loaded[Client]{}, false, nil
	}
	if err != nil {
		return usecase.Loaded[Client]{}, false, err
	}
	return usecase.LoadedFrom(client, version, c), true, nil
}

func (repo) Insert(ctx context.Context, tx *database.Tx, client fw.ClientID, c Client) error {
	if c.Code != client {
		return errors.New("clientlifecycle: a row is written for its own client only")
	}
	_, err := tx.Conn().Exec(ctx, insertRow, values(c)...)
	return err
}

func (repo) Update(ctx context.Context, tx *database.Tx, client fw.ClientID, c Client, v usecase.VersionCheck) (int64, error) {
	if c.Code != client {
		return 0, errors.New("clientlifecycle: a row is written for its own client only")
	}
	tag, err := tx.Conn().Exec(ctx, updateRow, append(values(c), v.Next, v.Expected)...)
	return tag.RowsAffected(), err
}

// conn is a pool or a transaction.
type conn interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// readRow reads a client's row; false when there is none.
func readRow(ctx context.Context, q conn, client fw.ClientID, lock bool) (Client, int64, bool, error) {
	sql := selectOne
	if lock {
		sql = selectLocked
	}
	c, version, err := scanClient(q.QueryRow(ctx, sql, client.String()))
	if errors.Is(err, pgx.ErrNoRows) {
		return Client{}, 0, false, nil
	}
	if err != nil {
		return Client{}, 0, false, err
	}
	return c, version, true, nil
}

// readAll reads every row, in order of code.
func readAll(ctx context.Context, db *database.DB) ([]Client, error) {
	rows, err := db.Pool().Query(ctx, selectAll)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Client
	for rows.Next() {
		c, _, err := scanClient(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// rewrite writes a row the caller read at version, outside a use case: what the platform said,
// the bookkeeping of a run, a recorded failure. It bumps the version, so a use case that read the
// row before conflicts and loads it again. False when the row changed in the meantime.
func rewrite(ctx context.Context, q conn, c Client, version int64) (bool, error) {
	tag, err := q.Exec(ctx, updateRow, append(values(c), version+1, version)...)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}
