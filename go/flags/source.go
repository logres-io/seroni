package flags

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/fw"
)

// Sentinel errors returned by drivers and managers.
var (
	// ErrWatchUnsupported is returned by SnapshotSource.Watch when a driver only supports polling.
	ErrWatchUnsupported = errors.New("flags: watch is not supported by this driver")
	// ErrNotFound means no flag with the requested key exists.
	ErrNotFound = errors.New("flags: flag not found")
	// ErrLocked means a client administrator attempted to modify a locked client override.
	ErrLocked = errors.New("flags: client override is locked by an operator")
	// ErrOperatorsOnly means a non-operator attempted to modify an operators-only flag or field.
	ErrOperatorsOnly = errors.New("flags: flag is operators-only")
	// ErrValidation means an input value, rule, or key failed validation.
	ErrValidation = errors.New("flags: validation error")
	// ErrConflict means an optimistic-concurrency version check failed.
	ErrConflict = errors.New("flags: version conflict")
	// ErrReadOnly means the configured driver does not support mutations through this process.
	ErrReadOnly = errors.New("flags: store is read-only")
)

// SnapshotSource supplies immutable, versioned flag snapshots to the in-memory evaluator.
type SnapshotSource interface {
	// Load fetches the latest snapshot. When sinceRevision matches the current revision, Load
	// returns (Snapshot{}, false, nil) without resending unchanged state.
	Load(ctx context.Context, sinceRevision string) (Snapshot, bool, error)
	// Watch blocks until ctx is cancelled or the connection fails, invoking onChange whenever
	// the backing store's revision advances. Drivers without push notifications return
	// ErrWatchUnsupported and the module falls back to periodic polling.
	Watch(ctx context.Context, onChange func()) error
}

// ManagedFlag is the full view of one flag returned by a Manager for admin pages and APIs.
type ManagedFlag struct {
	Definition Definition
	InCode     bool
	State      FlagState
	Version    int64
	UpdatedAt  time.Time
}

// UpdateFlagInput mutates operator-controlled properties of a flag. Nil pointer fields are left
// unchanged; ClearDefault removes the stored global default override so the code default applies.
type UpdateFlagInput struct {
	Killed       *bool
	DefaultValue any
	SetDefault   bool
	ClearDefault bool
	Rules        []Rule
	SetRules     bool
}

// ClientOverrideInput mutates one client's override on a flag.
type ClientOverrideInput struct {
	ClientIdentifier string
	Value            any
	SetValue         bool
	ClearValue       bool
	SubRules         []Rule
	SetSubRules      bool
	Locked           *bool
	// AsClient makes the change as an administrator of the client and not as an operator: the store
	// refuses it with ErrOperatorsOnly unless the flag is CLIENT_MANAGED, and with ErrLocked while an
	// operator has locked the override. It checks both where it writes, so that a lock set at the
	// same moment is never passed.
	AsClient bool
}

// DeleteOverrideInput says how one client's override is removed.
type DeleteOverrideInput struct {
	// AsClient is [ClientOverrideInput]'s.
	AsClient bool
}

// ClientMayChange is the check a [Manager] makes for a change with AsClient, on the flag as it is
// at the moment of the write.
func ClientMayChange(def Definition, override ClientOverride) error {
	if def.Governance != GovernanceClientManaged {
		return fmt.Errorf("%w: flag '%s'", ErrOperatorsOnly, def.Key)
	}
	if override.Locked {
		return fmt.Errorf("%w: flag '%s'", ErrLocked, def.Key)
	}
	return nil
}

// Manager is the optional read/write management contract implemented by memory, database, redis,
// and platform drivers to power headless admin sections (flagsadmin).
type Manager interface {
	// SyncDefinitions persists code-declared metadata without overwriting runtime overrides.
	SyncDefinitions(ctx context.Context, defs []Definition) error
	// ListFlags returns all known flags (including orphaned flags with InCode == false).
	ListFlags(ctx context.Context) ([]ManagedFlag, error)
	// GetFlag returns one flag by key or ErrNotFound.
	GetFlag(ctx context.Context, key string) (ManagedFlag, error)
	// UpdateFlag applies operator changes (master kill switch, global default, global rules).
	UpdateFlag(ctx context.Context, cx fw.Context, key string, in UpdateFlagInput) (ManagedFlag, error)
	// SetClientOverride sets or updates one client's override.
	SetClientOverride(ctx context.Context, cx fw.Context, key string, clientID string, in ClientOverrideInput) (ManagedFlag, error)
	// DeleteClientOverride removes one client's override.
	DeleteClientOverride(ctx context.Context, cx fw.Context, key string, clientID string, in DeleteOverrideInput) (ManagedFlag, error)
	// DeleteOrphan deletes a flag whose InCode is false.
	DeleteOrphan(ctx context.Context, cx fw.Context, key string) error
}
