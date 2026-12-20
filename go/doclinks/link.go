package doclinks

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/b64url"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/usecase"
)

// The reasons of an [InvalidLinkError] (contract section 4.2).
const (
	ReasonNoClient            = "NO_CLIENT"
	ReasonUnknownStore        = "UNKNOWN_STORE"
	ReasonCannotSign          = "CANNOT_SIGN"
	ReasonInvalidKey          = "INVALID_KEY"
	ReasonKeyOutsideClient    = "KEY_OUTSIDE_CLIENT"
	ReasonInvalidDownloadName = "INVALID_DOWNLOAD_NAME"
	ReasonInvalidReference    = "INVALID_REFERENCE"
	ReasonInvalidExpiry       = "INVALID_EXPIRY"
	ReasonInvalidMaxUses      = "INVALID_MAX_USES"
	// ReasonInvalidID is a revocation by an id that is not dl_ and a TSID ([ByID]).
	ReasonInvalidID = "INVALID_ID"
)

// InvalidLinkError is a link or a revocation the module refuses. It names the field, never its
// value.
type InvalidLinkError struct {
	Reason string
	Field  string
}

func (e *InvalidLinkError) Error() string {
	return "doclinks: the " + e.Field + " is refused (" + e.Reason + ")"
}

func invalid(reason, field string) error { return &InvalidLinkError{Reason: reason, Field: field} }

// ErrZeroLink is returned for the zero [Link]: one that [Links.New] did not make.
var ErrZeroLink = errors.New("doclinks: the zero Link")

// ErrZeroRevocation is returned for the zero [Revocation]: one that [ByID] or [ByReference] did not
// make.
var ErrZeroRevocation = errors.New("doclinks: the zero Revocation")

// Document is what a link gives: one value of one object store.
type Document struct {
	// Store is the object store's name.
	Store string
	// Key is the value's key, under the client's prefix. A link serves whatever value is at the key
	// when it is opened: write each document to a key of its own and never overwrite it.
	Key string
	// DownloadAs, when set, makes the answer a download with this file name. It is stored in plain
	// text: never a person's name.
	DownloadAs string
}

// LinkOption sets the expiry or the use limit of a link.
type LinkOption func(*linkOptions)

type linkOptions struct {
	expiry     time.Duration
	expirySet  bool
	maxUses    int
	maxUsesSet bool
}

// Expires sets how long the link works, from the moment it is made: [MinExpiry] to [MaxExpiry];
// default [DefaultExpiry]. The link stops at that instant whatever its uses.
func Expires(d time.Duration) LinkOption {
	return func(o *linkOptions) { o.expiry, o.expirySet = d, true }
}

// MaxUses limits how many redirects the link answers: 1 to [MaxUsesLimit]; without it the link is
// used as often as its holders like until it expires. A use is a redirect answered. Mail security
// products fetch links before the person clicks, so a limit below about 5 is often spent before
// the reader sees the document.
func MaxUses(n int) LinkOption {
	return func(o *linkOptions) { o.maxUses, o.maxUsesSet = n, true }
}

// row is what a link writes.
type row struct {
	client      fw.ClientID
	hash        [sha256.Size]byte
	store       string
	key         string
	download    string
	reference   string
	createdAt   time.Time
	expiresAt   time.Time
	maxUses     int // 0: no limit
	principal   string
	correlation string
}

// Link is a document link made by [Links.New]: its id, which may go anywhere, and its URL, which
// carries the secret and goes into the message that carries it and nowhere else. Printed or logged
// it shows "[document link dl_...]"; it refuses to be written as JSON or text.
type Link struct {
	links *Links
	cx    fw.Context
	id    string
	url   string
	row   row
}

// ID returns the link's id, dl_<TSID>. It is not a secret.
func (k Link) ID() string { return k.id }

// URL returns the link with its secret: put it into the message's bodies and nowhere else (not a
// log line, an event, an audit row, a view or a response). It cannot be had again.
func (k Link) URL() string { return k.url }

// IsZero reports whether k is the zero Link.
func (k Link) IsZero() bool { return k.links == nil }

// Step returns the plan step that writes the link's row in the run's transaction (a
// usecase.Statement) and, once the run commits, counts and logs it (a usecase.AfterCommit). Add it
// to the plan of the use case that sends the message carrying the link, once. The zero Link has no
// step (nil, which the runner refuses).
func (k Link) Step() usecase.Step {
	if k.links == nil {
		return nil
	}
	return usecase.Steps(
		usecase.Statement(k.cx, func(ctx context.Context, tx *database.Tx) error { return k.links.insert(ctx, tx.Conn(), k) }),
		usecase.AfterCommit(func(ctx context.Context) { k.links.reportCreated(ctx, k) }))
}

func (k Link) redacted() string { return "[document link " + k.id + "]" }

// String returns "[document link dl_...]": never the secret.
func (k Link) String() string { return k.redacted() }

// GoString returns the redaction too, so %#v does not print the secret.
func (k Link) GoString() string { return k.redacted() }

// Format prints the redaction for every verb.
func (k Link) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, k.redacted()) }

// LogValue is the redaction.
func (k Link) LogValue() slog.Value { return slog.StringValue(k.redacted()) }

var errNotSerialisable = errors.New("doclinks: a document link is not written as JSON or text: use URL() where it belongs")

// MarshalJSON always fails: a link is not sent out by accident.
func (k Link) MarshalJSON() ([]byte, error) { return nil, errNotSerialisable }

// MarshalText always fails: a link is not sent out by accident.
func (k Link) MarshalText() ([]byte, error) { return nil, errNotSerialisable }

// New makes a link to doc for cx's client (contract section 4). It writes nothing: add
// [Link.Step] to the plan, or write it with [Links.Write] in the caller's transaction. Call it in
// Execute, once per message: a retried attempt runs Execute again and makes a new link, and the
// discarded attempt's row was never committed. reference is what the link is about, normally the
// message's reference ("invoice:inv_..."): revocation finds links by it. The error is
// fw.ErrZeroContext or an *InvalidLinkError.
func (l *Links) New(cx fw.Context, doc Document, reference string, opts ...LinkOption) (Link, error) {
	if cx.IsZero() {
		return Link{}, fw.ErrZeroContext
	}
	client := cx.Client()
	if client == fw.PlatformClient {
		return Link{}, invalid(ReasonNoClient, "client")
	}
	store, err := l.stores.Get(doc.Store)
	if err != nil || store == nil {
		return Link{}, invalid(ReasonUnknownStore, "store")
	}
	if !l.signs[doc.Store] {
		return Link{}, invalid(ReasonCannotSign, "store")
	}
	if objectstore.CheckKey(doc.Key) != nil {
		return Link{}, invalid(ReasonInvalidKey, "key")
	}
	if !strings.HasPrefix(doc.Key, l.prefix(client)) {
		return Link{}, invalid(ReasonKeyOutsideClient, "key")
	}
	if doc.DownloadAs != "" && objectstore.CheckDownloadName(doc.DownloadAs) != nil {
		return Link{}, invalid(ReasonInvalidDownloadName, "download name")
	}
	if !validReference(reference) {
		return Link{}, invalid(ReasonInvalidReference, "reference")
	}
	o := linkOptions{expiry: DefaultExpiry}
	for _, f := range opts {
		if f != nil {
			f(&o)
		}
	}
	if o.expiry < MinExpiry || o.expiry > MaxExpiry {
		return Link{}, invalid(ReasonInvalidExpiry, "expiry")
	}
	if o.maxUsesSet && (o.maxUses < 1 || o.maxUses > MaxUsesLimit) {
		return Link{}, invalid(ReasonInvalidMaxUses, "use limit")
	}
	secret := make([]byte, secretBytes)
	if _, err := rand.Read(secret); err != nil {
		return Link{}, fmt.Errorf("doclinks: the random source failed: %w", err)
	}
	id := l.ids.Prefixed(idPrefix)
	now := l.clock.Now()
	r := row{
		client: client, hash: sha256.Sum256(secret), store: doc.Store, key: doc.Key, download: doc.DownloadAs,
		reference: reference, createdAt: now, expiresAt: now.Add(o.expiry), maxUses: o.maxUses,
		correlation: cx.Correlation().String(),
	}
	if p, ok := cx.Principal(); ok {
		r.principal = p.String()
	}
	return Link{links: l, cx: cx, id: id, url: linkURL(l.base, id, secret), row: r}, nil
}

// Write writes the link's row in tx, the transaction a framework helper handed the caller's work
// (logres.Once, a workflow state, a long run's step), beside the message that
// carries the link, for a receiver that only notifies (contract section 4.1). A use case adds
// [Link.Step] to its plan instead. It is counted and logged when it is written, since the module
// cannot see the caller's commit. There is no way to write a link in a transaction of its own.
func (l *Links) Write(ctx context.Context, tx *database.Tx, k Link) error {
	if k.links == nil {
		return ErrZeroLink
	}
	if tx == nil {
		return errors.New("doclinks: Write needs the caller's transaction")
	}
	if k.links != l {
		return errors.New("doclinks: the link was made by another Links")
	}
	if err := l.insert(ctx, tx.Conn(), k); err != nil {
		return err
	}
	l.reportCreated(ctx, k)
	return nil
}

const insertSQL = `INSERT INTO fw_document_links (id, client_id, token_hash, store, object_key, download_name, reference,
    created_at, expires_at, max_uses, principal_id, correlation_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`

func (l *Links) insert(ctx context.Context, tx database.Conn, k Link) error {
	r := k.row
	_, err := tx.Exec(ctx, insertSQL, k.id, r.client.String(), r.hash[:], r.store, r.key, nullable(r.download), r.reference,
		r.createdAt, r.expiresAt, nullableInt(r.maxUses), nullable(r.principal), r.correlation)
	if err != nil {
		return fmt.Errorf("doclinks: writing link %s: %w", k.id, err)
	}
	return nil
}

func (l *Links) reportCreated(ctx context.Context, k Link) {
	l.created.Inc()
	l.log.InfoContext(ctx, "document link created", slog.String("link_id", k.id), slog.String("client", k.row.client.String()),
		slog.String("store", k.row.store), slog.Time("expires_at", k.row.expiresAt))
}

// Revocation names the links a revocation reaches: [ByID] or [ByReference].
type Revocation struct {
	id, reference string
}

// ByID revokes the link with this id, if it is the Context's client's.
func ByID(id string) Revocation { return Revocation{id: id} }

// ByReference revokes every link of the Context's client made under this reference.
func ByReference(reference string) Revocation { return Revocation{reference: reference} }

// Revoke returns the plan step that revokes the links which reaches, for cx's client only (contract
// section 7): a usecase.Statement that sets revoked_at on those of the client's links that exist
// when it runs and are not revoked yet, in the use case that withdraws the document, and once the
// run commits counts them (fw_document_links_revoked_total). A link made later under the same
// reference, even in the same plan after this step, is not revoked; revoking nothing is not an
// error. A revoked link gets the one answer at once, on every replica. The error is
// fw.ErrZeroContext, [ErrZeroRevocation] or an *InvalidLinkError (NO_CLIENT, INVALID_ID,
// INVALID_REFERENCE).
func (l *Links) Revoke(cx fw.Context, which Revocation) (usecase.Step, error) {
	if cx.IsZero() {
		return nil, fw.ErrZeroContext
	}
	if cx.Client() == fw.PlatformClient {
		return nil, invalid(ReasonNoClient, "client")
	}
	var column, value string
	switch {
	case which.id != "":
		if !validID(which.id) {
			return nil, invalid(ReasonInvalidID, "id")
		}
		column, value = "id", which.id
	case which.reference != "":
		if !validReference(which.reference) {
			return nil, invalid(ReasonInvalidReference, "reference")
		}
		column, value = "reference", which.reference
	default:
		return nil, ErrZeroRevocation
	}
	client := cx.Client().String()
	correlation := cx.Correlation().String()
	var revoked int64
	statement := "UPDATE fw_document_links SET revoked_at = $3, revoked_correlation_id = $4 " +
		"WHERE client_id = $1 AND " + column + " = $2 AND revoked_at IS NULL"
	return usecase.Steps(
		usecase.Statement(cx, func(ctx context.Context, tx *database.Tx) error {
			tag, err := tx.Conn().Exec(ctx, statement, client, value, l.clock.Now(), correlation)
			if err != nil {
				return fmt.Errorf("doclinks: revoking links: %w", err)
			}
			revoked = tag.RowsAffected()
			return nil
		}),
		usecase.AfterCommit(func(ctx context.Context) {
			if revoked == 0 {
				return
			}
			l.revoked.Add(float64(revoked))
			l.log.InfoContext(ctx, "document links revoked", slog.String("client", client), slog.Int64("revoked", revoked))
		})), nil
}

// validReference is the reference's rule (mail contract section 3): 1 to 255 code points of valid
// UTF-8, no control character.
func validReference(s string) bool {
	if s == "" || !utf8.ValidString(s) || utf8.RuneCountInString(s) > 255 {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// secretBytes is the size of a link's secret: 256 random bits.
const secretBytes = 32

// secretLength is the text of a secret: 43 characters of base64url without padding.
const secretLength = 43

// linkURL is {base}{path}/{id}?k={secret}; base already holds the path.
func linkURL(base, id string, secret []byte) string {
	return base + "/" + id + "?k=" + b64url.Encode(secret)
}

// validID reports whether id is dl_ and a TSID in its canonical text.
func validID(id string) bool {
	tsid, ok := strings.CutPrefix(id, IDPrefix+"_")
	if !ok || len(tsid) != 13 {
		return false
	}
	v, ok := fw.DecodeTSID(tsid)
	return ok && fw.EncodeTSID(v) == tsid
}

// parseSecret returns the secret of a query string: exactly one k, of 43 canonical base64url
// characters. Other parameters are ignored.
func parseSecret(rawQuery string) ([]byte, bool) {
	var found string
	count := 0
	for part := range strings.SplitSeq(rawQuery, "&") {
		name, value, _ := strings.Cut(part, "=")
		if name != "k" {
			continue
		}
		count++
		found = value
	}
	if count != 1 || len(found) != secretLength {
		return nil, false
	}
	b, err := b64url.Decode(found)
	if err != nil || len(b) != secretBytes {
		return nil, false
	}
	return b, true
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func nullableInt(n int) any {
	if n == 0 {
		return nil
	}
	return n
}
