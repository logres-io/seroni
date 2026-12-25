package clientlifecycle

import (
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// State is where a client is in the application (contract section 5).
type State string

// The states.
const (
	// Onboarding: the platform says serve it; the onboarding hooks have not finished.
	Onboarding State = "ONBOARDING"
	// Active: served.
	Active State = "ACTIVE"
	// Suspended: the platform says hold it; the data is untouched.
	Suspended State = "SUSPENDED"
	// Offboarding: the platform announced its offboarding with a date.
	Offboarding State = "OFFBOARDING"
	// Purging: the purge has started and cannot be taken back.
	Purging State = "PURGING"
	// Purged: the purge is complete and proved.
	Purged State = "PURGED"
)

// EnumValues implements openapi.EnumValuer.
func (State) EnumValues() []string {
	return []string{string(Onboarding), string(Active), string(Suspended), string(Offboarding), string(Purging), string(Purged)}
}

// The transitions whose hooks run in a long run of the kind client-lifecycle.
const (
	transitionOnboard = "onboard"
	transitionSuspend = "suspend"
	transitionResume  = "resume"
	transitionPurge   = "purge"
)

// The failure codes the module records on a row (contract sections 4.2, 5, 9). A hook's own code
// is recorded as the hook returned it.
const (
	FailureGoneWithoutOffboarding = "GONE_WITHOUT_OFFBOARDING"
	FailureIdentifierReused       = "IDENTIFIER_REUSED"
	FailureDateTooNear            = "DATE_TOO_NEAR"
	FailureExportNotDone          = "EXPORT_NOT_DONE"
	FailureClaimRefused           = "CLAIM_REFUSED"
)

// Client is a client's row in the registry, fw_clients (contract section 4.1). Instants that are
// not set are the zero time.
type Client struct {
	// Code is the client's code (the platform's identifier); PlatformID the platform's id ("" for
	// a client named in code).
	Code       fw.ClientID
	PlatformID string
	State      State
	// What the platform last said: the entitlement, the status (ACTIVE, SUSPENDED, INACTIVE or
	// GONE), the revision applied, and when an answer was last applied or confirmed.
	PlatformEntitled  bool
	PlatformStatus    string
	PlatformRevision  int64
	PlatformCheckedAt time.Time
	FirstSeenAt       time.Time
	OnboardedAt       time.Time
	SuspendedAt       time.Time
	ResumedAt         time.Time
	// The offboarding: the platform's id, when it was announced, its date, and when the purge
	// starts; DateConfirmedBy the operator who confirmed a date nearer than client-lifecycle.min-wait.
	OffboardingID          string
	OffboardingAnnouncedAt time.Time
	OffboardDate           time.Time
	PurgeAt                time.Time
	DateConfirmedBy        string
	// The offboarding export, and the latest export of any kind.
	ExportedAt        time.Time
	ExportRunID       string
	LatestExportRunID string
	// PurgeForcedBy is the operator who started the purge without an export.
	PurgeForcedBy  string
	PurgeStartedAt time.Time
	KeyDestroyedAt time.Time
	PurgedAt       time.Time
	// RunID is the long run of the transition under way and RunTransition its transition
	// (onboard, suspend, resume or purge); PendingTransition one that waits for it to end.
	RunID             string
	RunTransition     string
	PendingTransition string
	// The last failure of the transition under way: a code, never a message.
	FailureCode string
	FailureAt   time.Time
	Failures    int
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// AuditEntity implements usecase.Aggregate.
func (c Client) AuditEntity() usecase.Entity {
	return usecase.Entity{Type: "Client", ID: c.Code.String()}
}

// serve reports whether what the platform last said is "serve".
func (c Client) serve() bool { return c.PlatformEntitled && c.PlatformStatus == PlatformActive }

// verdict is what the platform decides (contract section 5).
type verdict int

const (
	hold verdict = iota
	serve
	offboard
)

func (v verdict) String() string {
	switch v {
	case serve:
		return "serve"
	case offboard:
		return "offboard"
	case hold:
	}
	return "hold"
}

// verdictOf works out the platform's decision from an answer; found is false when the platform no
// longer knows the client or its entitlement.
func verdictOf(a PlatformState, found bool) verdict {
	switch {
	case !found:
		return hold
	case a.Offboarding != nil:
		return offboard
	case a.Enabled && a.Status == PlatformActive:
		return serve
	}
	return hold
}

// decision is what one answer of the platform does to a row: the pure part of the use case
// apply-platform-state, fixed by the vectors in conformance/client-lifecycle/.
type decision struct {
	// change says the row's state changes, or a row is written (to is the new state); false is an
	// update of what the platform said, or nothing.
	change bool
	to     State
	// event is the last segment of the event type the use case emits.
	event string
	// start is the transition whose run starts ("" none); export starts the offboarding export;
	// timer sets the purge timer; cleanup deletes the export's objects; fresh makes the row a new
	// client (a purged client entitled again).
	start   string
	export  bool
	timer   bool
	cleanup bool
	fresh   bool
	// failure is recorded on the row; refused leaves the row as it is (IDENTIFIER_REUSED).
	failure string
	refused bool
	// stale says the answer is not newer than the row's: nothing to do.
	stale bool
}

// newer says whether the platform's answer says more than the row does. The same revision does so only
// for a client recorded as gone: the platform knows it again, and raises no revision for that.
func newer(revision, known int64, platformStatus string) bool {
	return revision > known || revision == known && platformStatus == PlatformGone
}

// rowFacts is what the decision reads of a row.
type rowFacts struct {
	state          State
	platformID     string
	revision       int64
	platformStatus string
	onboarded      bool
	purgedAt       time.Time
	offboardingID  string
}

func factsOf(c Client) rowFacts {
	return rowFacts{
		state: c.State, platformID: c.PlatformID, revision: c.PlatformRevision, platformStatus: c.PlatformStatus,
		onboarded: !c.OnboardedAt.IsZero(), purgedAt: c.PurgedAt, offboardingID: c.OffboardingID,
	}
}

// decide is the transition table of contract section 5. row is nil when the registry has no row
// for the client; adopt says a client the platform serves is written ACTIVE at once
// ([AdoptExisting] while the registry has never been filled).
func decide(row *rowFacts, a PlatformState, found, adopt bool) decision {
	v := verdictOf(a, found)
	if row == nil {
		switch v {
		case serve:
			to := Onboarding
			if adopt {
				to = Active
			}
			return decision{change: true, to: to, event: "onboarding-started", start: transitionOnboard}
		case offboard:
			return decision{change: true, to: Offboarding, event: "offboarding-started", export: true, timer: true}
		case hold:
		}
		return decision{stale: true}
	}
	if found && row.platformID != a.PlatformID {
		if row.state == Purged && v == serve && a.EntitledAt.After(row.purgedAt) {
			return decision{change: true, to: Onboarding, event: "onboarding-started", start: transitionOnboard, fresh: true}
		}
		return decision{refused: true, failure: FailureIdentifierReused}
	}
	if found && !newer(a.Revision, row.revision, row.platformStatus) {
		return decision{stale: true}
	}
	if !found && row.platformStatus == PlatformGone {
		return decision{stale: true}
	}
	enterOffboarding := decision{change: true, to: Offboarding, event: "offboarding-started", export: true, timer: true}
	switch row.state {
	case Onboarding:
		if v == offboard {
			return enterOffboarding
		}
	case Active:
		switch v {
		case offboard:
			return enterOffboarding
		case hold:
			d := decision{change: true, to: Suspended, event: "suspended", start: transitionSuspend}
			if !found {
				d.failure = FailureGoneWithoutOffboarding
			}
			return d
		case serve:
		}
	case Suspended:
		switch v {
		case offboard:
			return enterOffboarding
		case serve:
			return decision{change: true, to: Active, event: "resumed", start: transitionResume}
		case hold:
		}
	case Offboarding:
		switch {
		case !found:
			// the platform refuses to delete a client or remove an entitlement while an offboarding
			// is open, so this is not expected; the claim will answer UNKNOWN and an operator decides
		case v == offboard && a.Offboarding.ID != row.offboardingID:
			// the offboarding was cancelled and another announced: start again under the new one
			d := enterOffboarding
			d.cleanup = true
			return d
		case v != offboard:
			to := Suspended
			switch {
			case !row.onboarded:
				to = Onboarding
			case v == serve:
				to = Active
			}
			d := decision{change: true, to: to, event: "offboarding-cancelled", cleanup: true}
			if to == Onboarding {
				d.start = transitionOnboard
			}
			return d
		}
	case Purged:
		if v == serve && a.EntitledAt.After(row.purgedAt) {
			return decision{change: true, to: Onboarding, event: "onboarding-started", start: transitionOnboard, fresh: true}
		}
	case Purging:
	}
	d := decision{}
	if !found && row.state != Purged && row.state != Purging && row.state != Offboarding {
		d.failure = FailureGoneWithoutOffboarding
	}
	return d
}
