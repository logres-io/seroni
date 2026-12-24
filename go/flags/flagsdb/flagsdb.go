// Package flagsdb is the PostgreSQL feature-flag driver (flags contract sections 5 and 6): tables
// fw_feature_flags, fw_feature_flag_overrides and fw_feature_flag_revisions (migration set "flags",
// shared byte-for-byte with framework-flags-database), with transactional pg_notify('fw_flags_changed')
// and dedicated LISTEN for sub-second cross-replica invalidation.
package flagsdb

import (
	"context"
	"embed"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io/fs"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/usecase"
)

// ModuleID is the migration-set id shared with framework-flags-database (Java).
const ModuleID = "flags"

const notifyChannel = "fw_flags_changed"

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the embedded SQL migration set shared byte-for-byte with Java.
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err)
	}
	return sub
}

// Declare registers the flags database migration set on app (applied to the default database).
func Declare(app *fw.App) {
	app.Module(ModuleID).Migrations(Migrations())
}

// Option configures [Driver].
type Option func(*options)

type options struct{ instance string }

// Instance selects a named database instance instead of the default one.
func Instance(name string) Option { return func(o *options) { o.instance = name } }

// Driver returns a flags.DriverFactory backed by PostgreSQL on dbs.
func Driver(dbs *database.Databases, opts ...Option) flags.DriverFactory {
	var o options
	for _, opt := range opts {
		opt(&o)
	}
	return func(ctx context.Context, b *fw.Boot, defs []flags.Definition) (flags.DriverResult, error) {
		def, hasDefault := dbs.Default()
		db := def
		if o.instance != "" {
			named, err := dbs.Get(o.instance)
			if err != nil {
				return flags.DriverResult{}, err
			}
			db = named
		}
		if db == nil {
			return flags.DriverResult{}, errors.New("flagsdb: no database instance is configured")
		}
		if !hasDefault || db != def {
			if err := db.RequireTable(ctx, "fw_feature_flags", fmt.Sprintf("the database feature-flag store (instance '%s')", db.Name())); err != nil {
				return flags.DriverResult{}, err
			}
		}
		st := NewStore(db, b.Clock())
		audited, err := db.TableExists(ctx, "outbox_messages")
		if err != nil {
			return flags.DriverResult{}, fmt.Errorf("flagsdb: look for the outbox: %w", err)
		}
		if audited {
			st = st.WithAudit(b.Ids(), b.AppName())
		}
		if len(defs) > 0 {
			if err := st.SyncDefinitions(ctx, defs); err != nil {
				return flags.DriverResult{}, err
			}
		}
		return flags.DriverResult{Source: st, Manager: st, Name: "database"}, nil
	}
}

// Store implements flags.SnapshotSource and flags.Manager against PostgreSQL.
type Store struct {
	db          *database.DB
	clock       fw.Clock
	outbox      *usecase.OutboxWriter // nil when changes write no audit row
	application string
}

var (
	_ flags.SnapshotSource = (*Store)(nil)
	_ flags.Manager        = (*Store)(nil)
)

// NewStore creates a PostgreSQL-backed feature flag store on db.
func NewStore(db *database.DB, clock fw.Clock) *Store {
	if clock == nil {
		clock = fw.SystemClock()
	}
	return &Store{db: db, clock: clock}
}

// AuditEntityType is the entity type of the audit rows of flag changes; the entity id is the flag's key.
const AuditEntityType = "FeatureFlag"

// WithAudit returns the store writing an audit row in the transaction of every change an operator or
// a client's administrator makes: who, which flag, and what was asked for. It needs the table
// outbox_messages in the same database ([usecase.Declare]). [Driver] calls it when that table is there.
func (s *Store) WithAudit(ids *fw.Ids, application string) *Store {
	st := *s
	st.outbox, st.application = usecase.NewOutboxWriter(ids, s.clock), application
	return &st
}

func (s *Store) audit(ctx context.Context, tx pgx.Tx, cx fw.Context, key, operation string, data ...usecase.AuditField) error {
	if s.outbox == nil {
		return nil
	}
	e := usecase.AuditEntry{
		EntityType: AuditEntityType, EntityID: key, Operation: operation, Data: data, HasData: len(data) > 0,
		PerformedAt: s.clock.Now(), Source: s.application, ApplicationCode: s.application,
		CorrelationID: cx.Correlation().String(), Client: cx.Client(),
	}
	if p, ok := cx.Principal(); ok {
		e.PrincipalID = p.String()
	}
	if a, ok := cx.Actor(); ok {
		e.OperatorID, e.OperatorType = a.ID, a.Type
	}
	if app, ok := cx.Application(); ok {
		e.ApplicationCode = app.String()
	}
	if err := s.outbox.WriteAudit(ctx, dbtx.New(tx), e); err != nil {
		return fmt.Errorf("flagsdb: write the audit row of %q: %w", key, err)
	}
	return nil
}

// Load implements flags.SnapshotSource.
func (s *Store) Load(ctx context.Context, sinceRevision string) (flags.Snapshot, bool, error) {
	var rev int64
	if err := s.db.Pool().QueryRow(ctx, `SELECT revision FROM fw_feature_flag_revisions WHERE singleton = 1`).Scan(&rev); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			rev = 1
		} else {
			return flags.Snapshot{}, false, fmt.Errorf("flagsdb: read revision: %w", err)
		}
	}
	revStr := strconv.FormatInt(rev, 10)
	if sinceRevision != "" && sinceRevision == revStr {
		return flags.Snapshot{}, false, nil
	}
	managed, err := s.ListFlags(ctx)
	if err != nil {
		return flags.Snapshot{}, false, err
	}
	states := make([]flags.FlagState, 0, len(managed))
	for _, m := range managed {
		states = append(states, m.State)
	}
	return flags.Snapshot{Revision: revStr, Flags: states}, true, nil
}

// Watch implements flags.SnapshotSource using a dedicated LISTEN fw_flags_changed connection.
func (s *Store) Watch(ctx context.Context, onChange func()) error {
	pooled, err := s.db.Pool().Acquire(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return fmt.Errorf("flagsdb: acquire listen connection: %w", err)
	}
	conn := pooled.Hijack()
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()

	if _, err := conn.Exec(ctx, "LISTEN "+pgx.Identifier{notifyChannel}.Sanitize()); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return fmt.Errorf("flagsdb: listen on %s: %w", notifyChannel, err)
	}
	onChange()
	for {
		if _, err := conn.WaitForNotification(ctx); err != nil {
			if ctx.Err() != nil || errors.Is(err, context.Canceled) {
				return nil
			}
			return fmt.Errorf("flagsdb: wait for notification: %w", err)
		}
		onChange()
	}
}

// SyncDefinitions implements flags.Manager without overwriting runtime overrides.
func (s *Store) SyncDefinitions(ctx context.Context, defs []flags.Definition) error {
	for _, d := range defs {
		if err := d.Validate(); err != nil {
			return fmt.Errorf("%w: %w", flags.ErrValidation, err)
		}
	}
	tx, err := s.db.Pool().Begin(ctx)
	if err != nil {
		return fmt.Errorf("flagsdb: begin sync tx: %w", err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	now := s.clock.Now().UTC()
	keys := make([]string, 0, len(defs))
	for _, d := range defs {
		keys = append(keys, d.Key)
		allowedJSON, err := json.Marshal(nonNilSlice(d.AllowedValues))
		if err != nil {
			return err
		}
		defaultJSON, err := json.Marshal(d.DefaultAny())
		if err != nil {
			return err
		}
		var reviewAfter *time.Time
		if d.ReviewAfter != "" {
			parsed, err := time.Parse(time.DateOnly, d.ReviewAfter)
			if err != nil {
				return fmt.Errorf("%w: %w", flags.ErrValidation, err)
			}
			reviewAfter = &parsed
		}
		_, err = tx.Exec(ctx, `
INSERT INTO fw_feature_flags (
    flag_key, value_type, allowed_values, code_default, description,
    lifecycle, governance, expose_to_client, review_after, in_code, salt, updated_at
) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, TRUE, $1, $10)
ON CONFLICT (flag_key) DO UPDATE SET
    value_type       = EXCLUDED.value_type,
    allowed_values   = EXCLUDED.allowed_values,
    code_default     = EXCLUDED.code_default,
    description      = EXCLUDED.description,
    lifecycle        = EXCLUDED.lifecycle,
    governance       = EXCLUDED.governance,
    expose_to_client = EXCLUDED.expose_to_client,
    review_after     = EXCLUDED.review_after,
    in_code          = TRUE,
    updated_at       = EXCLUDED.updated_at`,
			d.Key, string(d.ValueType), string(allowedJSON), string(defaultJSON), d.Description,
			string(d.Lifecycle), string(d.Governance), d.ExposeToClient, reviewAfter, now)
		if err != nil {
			return fmt.Errorf("flagsdb: upsert flag %q: %w", d.Key, err)
		}
	}

	if len(keys) == 0 {
		if _, err := tx.Exec(ctx, `UPDATE fw_feature_flags SET in_code = FALSE, updated_at = $1 WHERE in_code = TRUE`, now); err != nil {
			return fmt.Errorf("flagsdb: mark orphaned flags: %w", err)
		}
	} else {
		if _, err := tx.Exec(ctx, `UPDATE fw_feature_flags SET in_code = FALSE, updated_at = $1 WHERE in_code = TRUE AND NOT (flag_key = ANY($2::text[]))`, now, keys); err != nil {
			return fmt.Errorf("flagsdb: mark orphaned flags: %w", err)
		}
	}

	if err := bumpAndNotify(ctx, tx, now); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ListFlags implements flags.Manager.
func (s *Store) ListFlags(ctx context.Context) ([]flags.ManagedFlag, error) {
	rows, err := s.db.Pool().Query(ctx, `
SELECT flag_key, value_type, allowed_values, code_default, description,
       lifecycle, governance, expose_to_client, review_after, in_code,
       killed, default_override, rules, salt, version, updated_at
  FROM fw_feature_flags
 ORDER BY flag_key`)
	if err != nil {
		return nil, fmt.Errorf("flagsdb: list flags: %w", err)
	}
	defer rows.Close()

	var out []flags.ManagedFlag
	byKey := map[string]int{}
	for rows.Next() {
		mf, err := scanFlagRow(rows)
		if err != nil {
			return nil, err
		}
		byKey[mf.Definition.Key] = len(out)
		out = append(out, mf)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("flagsdb: list flags rows: %w", err)
	}
	if len(out) == 0 {
		return out, nil
	}

	ovRows, err := s.db.Pool().Query(ctx, `
SELECT flag_key, client_id, value, sub_rules, locked
  FROM fw_feature_flag_overrides
 ORDER BY flag_key, client_id`)
	if err != nil {
		return nil, fmt.Errorf("flagsdb: list overrides: %w", err)
	}
	defer ovRows.Close()

	for ovRows.Next() {
		var fk, cid string
		var valRaw, subRaw []byte
		var locked bool
		if err := ovRows.Scan(&fk, &cid, &valRaw, &subRaw, &locked); err != nil {
			return nil, fmt.Errorf("flagsdb: scan override: %w", err)
		}
		idx, ok := byKey[fk]
		if !ok {
			continue
		}
		ov, err := decodeOverride(valRaw, subRaw, locked)
		if err != nil {
			return nil, err
		}
		out[idx].State.ClientOverrides[cid] = ov
	}
	if err := ovRows.Err(); err != nil {
		return nil, fmt.Errorf("flagsdb: list override rows: %w", err)
	}
	return out, nil
}

// GetFlag implements flags.Manager.
func (s *Store) GetFlag(ctx context.Context, key string) (flags.ManagedFlag, error) {
	row := s.db.Pool().QueryRow(ctx, `
SELECT flag_key, value_type, allowed_values, code_default, description,
       lifecycle, governance, expose_to_client, review_after, in_code,
       killed, default_override, rules, salt, version, updated_at
  FROM fw_feature_flags
 WHERE flag_key = $1`, key)
	mf, err := scanFlagRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return flags.ManagedFlag{}, flags.ErrNotFound
		}
		return flags.ManagedFlag{}, err
	}
	ovRows, err := s.db.Pool().Query(ctx, `
SELECT client_id, value, sub_rules, locked
  FROM fw_feature_flag_overrides
 WHERE flag_key = $1
 ORDER BY client_id`, key)
	if err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: get overrides for %q: %w", key, err)
	}
	defer ovRows.Close()
	for ovRows.Next() {
		var cid string
		var valRaw, subRaw []byte
		var locked bool
		if err := ovRows.Scan(&cid, &valRaw, &subRaw, &locked); err != nil {
			return flags.ManagedFlag{}, fmt.Errorf("flagsdb: scan override: %w", err)
		}
		ov, err := decodeOverride(valRaw, subRaw, locked)
		if err != nil {
			return flags.ManagedFlag{}, err
		}
		mf.State.ClientOverrides[cid] = ov
	}
	if err := ovRows.Err(); err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: override rows: %w", err)
	}
	return mf, nil
}

// UpdateFlag implements flags.Manager.
func (s *Store) UpdateFlag(ctx context.Context, cx fw.Context, key string, in flags.UpdateFlagInput) (flags.ManagedFlag, error) {
	tx, err := s.db.Pool().Begin(ctx)
	if err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: begin update tx: %w", err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	row := tx.QueryRow(ctx, `
SELECT flag_key, value_type, allowed_values, code_default, description,
       lifecycle, governance, expose_to_client, review_after, in_code,
       killed, default_override, rules, salt, version, updated_at
  FROM fw_feature_flags
 WHERE flag_key = $1
   FOR UPDATE`, key)
	mf, err := scanFlagRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return flags.ManagedFlag{}, flags.ErrNotFound
		}
		return flags.ManagedFlag{}, err
	}
	if in.SetDefault && !mf.Definition.ValidateValue(in.DefaultValue) {
		return flags.ManagedFlag{}, fmt.Errorf("%w: invalid default value for %q", flags.ErrValidation, key)
	}
	if in.SetRules {
		for _, r := range in.Rules {
			if err := r.Validate(mf.Definition); err != nil {
				return flags.ManagedFlag{}, fmt.Errorf("%w: %w", flags.ErrValidation, err)
			}
		}
	}

	killed := mf.State.Killed
	if in.Killed != nil {
		killed = *in.Killed
	}
	defVal := mf.State.DefaultValue
	if in.ClearDefault {
		defVal = nil
	} else if in.SetDefault {
		defVal = in.DefaultValue
	}
	rules := mf.State.Rules
	if in.SetRules {
		rules = in.Rules
	}
	var defJSON *string
	if defVal != nil {
		b, err := json.Marshal(defVal)
		if err != nil {
			return flags.ManagedFlag{}, err
		}
		str := string(b)
		defJSON = &str
	}
	if rules == nil {
		rules = []flags.Rule{}
	}
	rulesJSON, err := json.Marshal(rules)
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	now := s.clock.Now().UTC()
	_, err = tx.Exec(ctx, `
UPDATE fw_feature_flags
   SET killed = $2, default_override = $3::jsonb, rules = $4::jsonb,
       version = version + 1, updated_at = $5
 WHERE flag_key = $1`, key, killed, defJSON, string(rulesJSON), now)
	if err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: update flag %q: %w", key, err)
	}
	var asked []usecase.AuditField
	if in.Killed != nil {
		asked = append(asked, usecase.Field("killed", *in.Killed))
	}
	if in.ClearDefault || in.SetDefault {
		asked = append(asked, usecase.Field("defaultOverride", defVal))
	}
	if in.SetRules {
		asked = append(asked, usecase.Field("rules", rules))
	}
	if err := s.audit(ctx, tx, cx, key, "UpdateFeatureFlag", asked...); err != nil {
		return flags.ManagedFlag{}, err
	}
	if err := bumpAndNotify(ctx, tx, now); err != nil {
		return flags.ManagedFlag{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return flags.ManagedFlag{}, err
	}
	return s.GetFlag(ctx, key)
}

// SetClientOverride implements flags.Manager.
func (s *Store) SetClientOverride(ctx context.Context, cx fw.Context, key, clientID string, in flags.ClientOverrideInput) (flags.ManagedFlag, error) {
	if strings.TrimSpace(clientID) == "" {
		return flags.ManagedFlag{}, fmt.Errorf("%w: client id is required", flags.ErrValidation)
	}
	tx, err := s.db.Pool().Begin(ctx)
	if err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: begin override tx: %w", err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	row := tx.QueryRow(ctx, `
SELECT flag_key, value_type, allowed_values, code_default, description,
       lifecycle, governance, expose_to_client, review_after, in_code,
       killed, default_override, rules, salt, version, updated_at
  FROM fw_feature_flags
 WHERE flag_key = $1
   FOR UPDATE`, key)
	mf, err := scanFlagRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return flags.ManagedFlag{}, flags.ErrNotFound
		}
		return flags.ManagedFlag{}, err
	}
	if in.SetValue && !mf.Definition.ValidateValue(in.Value) {
		return flags.ManagedFlag{}, fmt.Errorf("%w: invalid override value for %q", flags.ErrValidation, key)
	}
	if in.SetSubRules {
		for _, r := range in.SubRules {
			if err := r.Validate(mf.Definition); err != nil {
				return flags.ManagedFlag{}, fmt.Errorf("%w: %w", flags.ErrValidation, err)
			}
		}
	}

	var existing flags.ClientOverride
	var valRaw, subRaw []byte
	var existingLocked bool
	err = tx.QueryRow(ctx, `
SELECT value, sub_rules, locked
  FROM fw_feature_flag_overrides
 WHERE flag_key = $1 AND client_id = $2`, key, clientID).Scan(&valRaw, &subRaw, &existingLocked)
	if err == nil {
		existing, err = decodeOverride(valRaw, subRaw, existingLocked)
		if err != nil {
			return flags.ManagedFlag{}, err
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: read override: %w", err)
	}
	if in.AsClient {
		if err := flags.ClientMayChange(mf.Definition, existing); err != nil {
			return flags.ManagedFlag{}, err
		}
	}

	if in.ClearValue {
		existing.Value = nil
	} else if in.SetValue {
		existing.Value = in.Value
	}
	if in.SetSubRules {
		existing.SubRules = in.SubRules
	}
	if in.Locked != nil {
		existing.Locked = *in.Locked
	}
	var valJSON *string
	if existing.Value != nil {
		b, err := json.Marshal(existing.Value)
		if err != nil {
			return flags.ManagedFlag{}, err
		}
		str := string(b)
		valJSON = &str
	}
	subRules := existing.SubRules
	if subRules == nil {
		subRules = []flags.Rule{}
	}
	subJSON, err := json.Marshal(subRules)
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	now := s.clock.Now().UTC()
	_, err = tx.Exec(ctx, `
INSERT INTO fw_feature_flag_overrides (flag_key, client_id, value, sub_rules, locked, version, updated_at)
VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, 1, $6)
ON CONFLICT (flag_key, client_id) DO UPDATE SET
    value      = EXCLUDED.value,
    sub_rules  = EXCLUDED.sub_rules,
    locked     = EXCLUDED.locked,
    version    = fw_feature_flag_overrides.version + 1,
    updated_at = EXCLUDED.updated_at`, key, clientID, valJSON, string(subJSON), existing.Locked, now)
	if err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: upsert override: %w", err)
	}
	asked := []usecase.AuditField{usecase.Field("clientId", clientID)}
	if in.ClearValue || in.SetValue {
		asked = append(asked, usecase.Field("value", existing.Value))
	}
	if in.SetSubRules {
		asked = append(asked, usecase.Field("subRules", subRules))
	}
	if in.Locked != nil {
		asked = append(asked, usecase.Field("locked", existing.Locked))
	}
	if err := s.audit(ctx, tx, cx, key, "SetFeatureFlagClientOverride", asked...); err != nil {
		return flags.ManagedFlag{}, err
	}
	if err := bumpAndNotify(ctx, tx, now); err != nil {
		return flags.ManagedFlag{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return flags.ManagedFlag{}, err
	}
	return s.GetFlag(ctx, key)
}

// DeleteClientOverride implements flags.Manager.
func (s *Store) DeleteClientOverride(ctx context.Context, cx fw.Context, key, clientID string, in flags.DeleteOverrideInput) (flags.ManagedFlag, error) {
	tx, err := s.db.Pool().Begin(ctx)
	if err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: begin delete override tx: %w", err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	// The flag is held first, as SetClientOverride holds it: a lock set meanwhile waits, or is seen.
	var governance string
	if err := tx.QueryRow(ctx, `SELECT governance FROM fw_feature_flags WHERE flag_key = $1 FOR UPDATE`, key).Scan(&governance); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return flags.ManagedFlag{}, flags.ErrNotFound
		}
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: check flag: %w", err)
	}
	if in.AsClient {
		var locked bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fw_feature_flag_overrides WHERE flag_key = $1 AND client_id = $2 AND locked)`, key, clientID).Scan(&locked); err != nil {
			return flags.ManagedFlag{}, fmt.Errorf("flagsdb: read lock: %w", err)
		}
		def := flags.Definition{Key: key, Governance: flags.Governance(governance)}
		if err := flags.ClientMayChange(def, flags.ClientOverride{Locked: locked}); err != nil {
			return flags.ManagedFlag{}, err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM fw_feature_flag_overrides WHERE flag_key = $1 AND client_id = $2`, key, clientID); err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: delete override: %w", err)
	}
	if err := s.audit(ctx, tx, cx, key, "DeleteFeatureFlagClientOverride", usecase.Field("clientId", clientID)); err != nil {
		return flags.ManagedFlag{}, err
	}
	if err := bumpAndNotify(ctx, tx, s.clock.Now().UTC()); err != nil {
		return flags.ManagedFlag{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return flags.ManagedFlag{}, err
	}
	return s.GetFlag(ctx, key)
}

// DeleteOrphan implements flags.Manager.
func (s *Store) DeleteOrphan(ctx context.Context, cx fw.Context, key string) error {
	tx, err := s.db.Pool().Begin(ctx)
	if err != nil {
		return fmt.Errorf("flagsdb: begin delete orphan tx: %w", err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var inCode bool
	if err := tx.QueryRow(ctx, `SELECT in_code FROM fw_feature_flags WHERE flag_key = $1 FOR UPDATE`, key).Scan(&inCode); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return flags.ErrNotFound
		}
		return fmt.Errorf("flagsdb: read flag %q: %w", key, err)
	}
	if inCode {
		return fmt.Errorf("%w: cannot delete flag %q still declared in code", flags.ErrValidation, key)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM fw_feature_flags WHERE flag_key = $1`, key); err != nil {
		return fmt.Errorf("flagsdb: delete flag %q: %w", key, err)
	}
	if err := s.audit(ctx, tx, cx, key, "DeleteFeatureFlag"); err != nil {
		return err
	}
	if err := bumpAndNotify(ctx, tx, s.clock.Now().UTC()); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func bumpAndNotify(ctx context.Context, tx pgx.Tx, now time.Time) error {
	var rev int64
	err := tx.QueryRow(ctx, `
INSERT INTO fw_feature_flag_revisions (singleton, revision, updated_at)
VALUES (1, 1, $1)
ON CONFLICT (singleton) DO UPDATE SET
    revision   = fw_feature_flag_revisions.revision + 1,
    updated_at = EXCLUDED.updated_at
RETURNING revision`, now).Scan(&rev)
	if err != nil {
		return fmt.Errorf("flagsdb: bump revision: %w", err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_notify($1, $2)`, notifyChannel, strconv.FormatInt(rev, 10)); err != nil {
		return fmt.Errorf("flagsdb: notify: %w", err)
	}
	return nil
}

type scanner interface {
	Scan(dest ...any) error
}

func scanFlagRow(s scanner) (flags.ManagedFlag, error) {
	var (
		key, vtRaw, desc, lcRaw, govRaw, salt string
		allowedRaw, codeDefRaw, defOvRaw      []byte
		rulesRaw                              []byte
		expose, inCode, killed                bool
		reviewDate                            pgtype.Date
		version                               int64
		updatedAt                             time.Time
	)
	err := s.Scan(
		&key, &vtRaw, &allowedRaw, &codeDefRaw, &desc,
		&lcRaw, &govRaw, &expose, &reviewDate, &inCode,
		&killed, &defOvRaw, &rulesRaw, &salt, &version, &updatedAt,
	)
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	vt, ok := flags.ParseValueType(vtRaw)
	if !ok {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: invalid value_type %q for %q", vtRaw, key)
	}
	lc, ok := flags.ParseLifecycle(lcRaw)
	if !ok {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: invalid lifecycle %q for %q", lcRaw, key)
	}
	gov, ok := flags.ParseGovernance(govRaw)
	if !ok {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: invalid governance %q for %q", govRaw, key)
	}
	var allowed []string
	if len(allowedRaw) > 0 {
		if err := json.Unmarshal(allowedRaw, &allowed); err != nil {
			return flags.ManagedFlag{}, fmt.Errorf("flagsdb: decode allowed_values for %q: %w", key, err)
		}
	}
	var codeDef any
	if err := json.Unmarshal(codeDefRaw, &codeDef); err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsdb: decode code_default for %q: %w", key, err)
	}
	def := flags.Definition{
		Key:            key,
		ValueType:      vt,
		AllowedValues:  allowed,
		Description:    desc,
		Lifecycle:      lc,
		Governance:     gov,
		ExposeToClient: expose,
	}
	switch vt {
	case flags.ValueBool:
		if b, ok := codeDef.(bool); ok {
			def.DefaultBool = b
		}
	case flags.ValueEnum:
		if str, ok := codeDef.(string); ok {
			def.DefaultEnum = str
		}
	}
	if reviewDate.Valid {
		def.ReviewAfter = reviewDate.Time.Format(time.DateOnly)
	}
	var defOv any
	if len(defOvRaw) > 0 {
		if err := json.Unmarshal(defOvRaw, &defOv); err != nil {
			return flags.ManagedFlag{}, fmt.Errorf("flagsdb: decode default_override for %q: %w", key, err)
		}
	}
	var rules []flags.Rule
	if len(rulesRaw) > 0 {
		if err := json.Unmarshal(rulesRaw, &rules); err != nil {
			return flags.ManagedFlag{}, fmt.Errorf("flagsdb: decode rules for %q: %w", key, err)
		}
	}
	return flags.ManagedFlag{
		Definition: def,
		InCode:     inCode,
		State: flags.FlagState{
			Key:             key,
			ValueType:       vt,
			Killed:          killed,
			DefaultValue:    defOv,
			Salt:            salt,
			Rules:           rules,
			ClientOverrides: map[string]flags.ClientOverride{},
		},
		Version:   version,
		UpdatedAt: updatedAt,
	}, nil
}

func decodeOverride(valRaw, subRaw []byte, locked bool) (flags.ClientOverride, error) {
	ov := flags.ClientOverride{Locked: locked}
	if len(valRaw) > 0 {
		if err := json.Unmarshal(valRaw, &ov.Value); err != nil {
			return flags.ClientOverride{}, fmt.Errorf("flagsdb: decode override value: %w", err)
		}
	}
	if len(subRaw) > 0 {
		if err := json.Unmarshal(subRaw, &ov.SubRules); err != nil {
			return flags.ClientOverride{}, fmt.Errorf("flagsdb: decode override sub_rules: %w", err)
		}
	}
	return ov, nil
}

func nonNilSlice(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}
