package clientlifecycle

import (
	"context"
	"errors"
	"time"

	"seroni.logres.io/go/fw"
)

// The client statuses the platform answers (platform's client lifecycle specification, section
// 3.1), and GONE, which the module records when the platform no longer knows the client or its
// entitlement.
const (
	PlatformActive    = "ACTIVE"
	PlatformSuspended = "SUSPENDED"
	PlatformInactive  = "INACTIVE"
	PlatformGone      = "GONE"
)

// PlatformState is what the platform says about one client to this application: the answer of
// GET /api/applications/{application}/client-states/{clientId}. It never carries a name, a status
// reason or a note.
type PlatformState struct {
	// PlatformID is the platform's id of the client (clt_...).
	PlatformID string
	// Client is the client's identifier: the framework's client code.
	Client fw.ClientID
	// Status is ACTIVE, SUSPENDED or INACTIVE.
	Status string
	// Enabled says the application is enabled for the client (the entitlement).
	Enabled bool
	// EntitledAt is when the entitlement row was created.
	EntitledAt time.Time
	// Offboarding is the open offboarding of the client for this application; nil when there is
	// none (or it was cancelled or reported).
	Offboarding *PlatformOffboarding
	// Revision rises with every change to the answer.
	Revision int64
}

// PlatformOffboarding is an offboarding the platform announced: the instant by which this application must
// have destroyed the client's data and its key.
type PlatformOffboarding struct {
	// ID is the platform's id of the offboarding (cof_...).
	ID string
	// AnnouncedAt is when the operator announced it; Date the instant the data must be gone by.
	AnnouncedAt, Date time.Time
	// ClaimedAt is when this application claimed it; zero before a claim.
	ClaimedAt time.Time
}

// ClaimAnswer is the platform's answer to a claim: purge, or do not.
type ClaimAnswer string

// The answers to a claim.
const (
	// ClaimAccepted: purge. The platform no longer lets the offboarding be cancelled.
	ClaimAccepted ClaimAnswer = "ACCEPTED"
	// ClaimCancelled: the offboarding was cancelled; do not purge.
	ClaimCancelled ClaimAnswer = "CANCELLED"
	// ClaimUnknown: the platform knows no such offboarding of this application; do not purge.
	ClaimUnknown ClaimAnswer = "UNKNOWN"
)

// Proof is what the report tells the platform: the instants of a completed purge.
type Proof struct {
	PurgeStartedAt time.Time
	// KeyDestroyedAt is zero when the application held no data key for the client.
	KeyDestroyedAt time.Time
	PurgedAt       time.Time
	NoCopyAfter    time.Time
}

// Source is what the module asks of the platform. The FlowCatalyst module implements it with the
// application's service account (flowcatalyst.ServeClientLifecycle); package clientlifecycletest
// has one a test drives.
type Source interface {
	// List answers every client that has an entitlement row for the application.
	List(ctx context.Context) ([]PlatformState, error)
	// One answers one client by its platform id; false when the platform no longer knows the client
	// or its entitlement (the module reads that as gone).
	One(ctx context.Context, platformID string) (PlatformState, bool, error)
	// Claim tells the platform the application is about to purge under the offboarding.
	Claim(ctx context.Context, offboardingID string) (ClaimAnswer, error)
	// Report tells the platform the purge is complete and answers when the platform recorded it.
	Report(ctx context.Context, offboardingID string, proof Proof) (time.Time, error)
}

// ErrNoSource is returned by a call that needs the platform when the module has none: the
// FlowCatalyst module is disabled and the clients are named in code ([Static]).
var ErrNoSource = errors.New("clientlifecycle: no platform to ask: the clients are named in code")
