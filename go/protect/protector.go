package protect

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"time"
	"unicode/utf8"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/secrets"
)

// ErasureWait is how long after a key was destroyed a copy of it can still exist: the platform's
// backups of a key it stored age out in 30 days, and a secret deleted in AWS Secrets Manager stays
// recoverable for at most as long (contract section 8).
const ErasureWait = 30 * 24 * time.Hour

// How long the lock a key is created or destroyed under is held without renewing, and how long a
// replica waits for another that holds it.
const (
	keyLockLease = 30 * time.Second
	keyLockWait  = 10 * time.Second
)

// The outcomes of the module's operations that are failures (contract section 10). Test with
// errors.Is.
var (
	// ErrNoKey (NO_KEY) means the client has no key and the secret store cannot be written to, so
	// none can be made: an operator provisions the key by hand. Nothing was stored.
	ErrNoKey = errors.New("NO_KEY: the client has no data key and the secret store cannot create one")
	// ErrErased (ERASED) means the client's key was destroyed: nothing can be written for it until
	// an operator removes the marker.
	ErrErased = errors.New("ERASED: the client's data key was destroyed")
	// ErrUnavailable means the client's key could not be read or made now: the secret store or the
	// lock store failed, the lock was not had in time, or the secret is not a key ring. Answer 503
	// or retry. Nothing is stored or returned in plaintext instead.
	ErrUnavailable = errors.New("the client's data key is unavailable")
	// ErrMalformed means a stored text is not a sealed text of this field and client: a bug or
	// tampering. It is logged at ERROR, without the text.
	ErrMalformed = errors.New("not a sealed text of this field and client")
	// ErrReadOnly means a key cannot be destroyed through the framework because the secret store
	// cannot be written to (env, file): an operator removes the key by hand.
	ErrReadOnly = errors.New("the secret store of the clients' data keys cannot be written to")
	// ErrUnknownField means a field that was not given to Declare, or the zero Field: a programming
	// error.
	ErrUnknownField = errors.New("not a declared protected field")
	// ErrNotText means a value that is not valid UTF-8: a protected value is text, so that a Java
	// replica reads what a Go replica sealed.
	ErrNotText = errors.New("a protected value must be valid UTF-8")
)

// Opening is how an open ended: [Opened] or [Erased].
//
//sumtype:decl
type Opening interface{ opening() }

// Opened carries the plaintext.
type Opened struct{ Value Value }

// Erased means the value can no longer be read: the client's key was destroyed, the client has no
// key at all, or the key the text was sealed under was retired from the ring. It is an expected
// outcome, to be shown as such; it is not an error and not a 500.
type Erased struct{}

func (Opened) opening() {}
func (Erased) opening() {}

// Provisioned is the result of [Protector.Provision].
type Provisioned struct {
	// KeyID is the id of the client's current key.
	KeyID string
	// Created is true when this call made the key, false when the client had one.
	Created bool
}

// Destroyed is the result of [Protector.Destroy]: the two instants an erasure record carries.
type Destroyed struct {
	// At is when the key was destroyed here: the instant in the marker.
	At time.Time
	// CompleteAfter is the date after which no copy of the key can exist: At plus [ErasureWait].
	CompleteAfter time.Time
	// Already is true when the key had been destroyed before this call; At is then the earlier
	// instant.
	Already bool
}

// The values of the metric's op label.
const (
	opSeal  = "seal"
	opOpen  = "open"
	opIndex = "index"
)

// Protector seals and opens the protected fields of an application, from [Build]. It is safe for
// concurrent use. It holds no key: every operation reads the client's key ring through the secrets
// resolver, whose cache decides how long a replica works with a ring after it changed.
type Protector struct {
	resolver *secrets.Resolver
	ref      secrets.Ref
	lock     *locks.Lock
	writable bool
	clock    fw.Clock
	log      *slog.Logger
	fields   map[string]*fieldSpec
	ops      *metrics.Counter
	// random fills a nonce, a new key and a new key id: crypto/rand outside tests.
	random func([]byte) error
	// lockLease and lockWait are keyLockLease and keyLockWait outside tests.
	lockLease, lockWait time.Duration
}

// keyState is what the client's secret holds.
type keyState int

const (
	// keysNone: the store's definite answer that there is no such secret.
	keysNone keyState = iota
	// keysRing: a key ring.
	keysRing
	// keysErased: the marker of a destroyed key.
	keysErased
	// keysBroken: something that is neither a ring nor a marker.
	keysBroken
)

type clientKeys struct {
	state    keyState
	ring     []ringKey
	erasedAt time.Time
}

func unavailable(client fw.ClientID, what string, cause error) error {
	if cause == nil {
		return fmt.Errorf("%w: client %s: %s", ErrUnavailable, client, what)
	}
	return fmt.Errorf("%w: client %s: %s: %w", ErrUnavailable, client, what, cause)
}

// check returns the declared field and the client of the context.
func (p *Protector) check(cx fw.Context, f Field) (*fieldSpec, fw.ClientID, error) {
	if cx.IsZero() {
		return nil, fw.ClientID{}, errors.New("protect: the zero Context: the client of a protected value comes from the caller's Context")
	}
	if f.spec == nil {
		return nil, fw.ClientID{}, fmt.Errorf("%w: the zero Field", ErrUnknownField)
	}
	if p.fields[f.spec.label] != f.spec {
		return nil, fw.ClientID{}, fmt.Errorf("%w: '%s' was not given to protect.Declare", ErrUnknownField, f.spec.label)
	}
	return f.spec, cx.Client(), nil
}

func (p *Protector) count(op, outcome string) { p.ops.With(op, outcome).Inc() }

// outcomeOf is the metric's outcome label of a failure.
func outcomeOf(err error) string {
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, ErrErased):
		return "erased"
	case errors.Is(err, ErrNoKey):
		return "no_key"
	case errors.Is(err, ErrMalformed):
		return "malformed"
	}
	return "unavailable"
}

// keys reads what the client's secret holds. The error is always [ErrUnavailable]: the store could
// not be read, or refused the client.
func (p *Protector) keys(ctx context.Context, client fw.ClientID) (clientKeys, error) {
	res, err := p.resolver.Resolve(ctx, client, p.ref)
	if err != nil {
		return clientKeys{}, unavailable(client, "the secret store could not be read", err)
	}
	switch v := res.(type) {
	case secrets.NotFound:
		return clientKeys{state: keysNone}, nil
	case secrets.Refused:
		// not a definite "no such secret": nothing is created and nothing reads as erased
		return clientKeys{}, unavailable(client, "the secret store refused the key's secret ("+v.Reason+")", nil)
	case secrets.Found:
		text := v.Secret.Reveal()
		if at, ok := parseMarker(text); ok {
			return clientKeys{state: keysErased, erasedAt: at}, nil
		}
		ring, err := parseRing(text)
		if err != nil {
			// the reason names a kid at most, never key material
			p.log.ErrorContext(ctx, "protect: the secret of a client's data key is neither a key ring nor an erasure marker",
				"client", client.String(), "secret", p.ref.String(), "reason", err.Error())
			return clientKeys{state: keysBroken}, nil
		}
		return clientKeys{state: keysRing, ring: ring}, nil
	}
	return clientKeys{}, unavailable(client, "the secret store gave no answer", nil)
}

var errBrokenRing = errors.New("the secret is not a key ring")

// readKeys is keys for a read: a ring, or none (the client reads as erased).
func (p *Protector) readKeys(ctx context.Context, client fw.ClientID) ([]ringKey, error) {
	ks, err := p.keys(ctx, client)
	if err != nil {
		return nil, err
	}
	if ks.state == keysBroken {
		return nil, unavailable(client, "the key ring cannot be read", errBrokenRing)
	}
	return ks.ring, nil // empty for none and for erased
}

// writeKeys is keys for a write: the ring, made when the client has none and the store can be
// written to. The second result is true when this call made it.
func (p *Protector) writeKeys(ctx context.Context, client fw.ClientID) ([]ringKey, bool, error) {
	ks, err := p.keys(ctx, client)
	if err != nil {
		return nil, false, err
	}
	switch ks.state {
	case keysRing:
		return ks.ring, false, nil
	case keysErased:
		return nil, false, fmt.Errorf("%w: client %s", ErrErased, client)
	case keysBroken:
		return nil, false, unavailable(client, "the key ring cannot be read", errBrokenRing)
	case keysNone:
	}
	if !p.writable || p.lock == nil {
		return nil, false, fmt.Errorf("%w: client %s, secret %s", ErrNoKey, client, p.ref)
	}
	return p.provision(ctx, client)
}

// held runs action under the fleet-wide lock of the client's key.
func held[T any](ctx context.Context, p *Protector, client fw.ClientID, action func(ctx context.Context) (T, error)) (T, error) {
	var zero T
	key, err := locks.ClientKey(client, lockName(p.ref))
	if err != nil {
		return zero, unavailable(client, "the key's lock cannot be named", err)
	}
	res, err := locks.With(ctx, p.lock, key, p.lockLease, p.lockWait, func(ctx context.Context, _ locks.Lease) (T, error) {
		return action(ctx)
	})
	switch {
	case err != nil && isOutcome(err):
		return zero, err
	case err != nil:
		return zero, unavailable(client, "the key's lock or the secret store failed", err)
	case res.Outcome == locks.NotAcquired:
		return zero, unavailable(client, "another replica holds the key's lock", nil)
	case res.Outcome == locks.Lost:
		// the work ran without exclusion: the caller tries again and reads what the store holds
		return zero, unavailable(client, "the key's lock was lost", nil)
	case res.Outcome == locks.Completed:
	}
	return res.Value, nil
}

// isOutcome reports whether err is already one of the module's outcomes.
func isOutcome(err error) bool {
	return errors.Is(err, ErrUnavailable) || errors.Is(err, ErrErased) || errors.Is(err, ErrNoKey) || errors.Is(err, ErrReadOnly)
}

type provisioning struct {
	ring    []ringKey
	created bool
}

// provision makes the client's key when there is still none, under the client's lock (contract
// section 7): reveal again inside the lock, write only on the store's definite answer that the
// secret does not exist, then read back what the store holds and work with that.
func (p *Protector) provision(ctx context.Context, client fw.ClientID) ([]ringKey, bool, error) {
	out, err := held(ctx, p, client, func(ctx context.Context) (provisioning, error) {
		ks, err := p.keys(ctx, client)
		if err != nil {
			return provisioning{}, err
		}
		switch ks.state {
		case keysRing:
			return provisioning{ring: ks.ring}, nil // another replica made it meanwhile
		case keysErased:
			return provisioning{}, fmt.Errorf("%w: client %s", ErrErased, client)
		case keysBroken:
			return provisioning{}, unavailable(client, "the key ring cannot be read", errBrokenRing)
		case keysNone:
		}
		fresh, err := p.newKey()
		if err != nil {
			return provisioning{}, unavailable(client, "no random bytes for a new key", err)
		}
		if err := ctx.Err(); err != nil {
			return provisioning{}, err // the lock was lost, or the caller gave up: write nothing
		}
		if err := p.resolver.Put(ctx, client, p.ref, config.NewSecret(formatRing([]ringKey{fresh}))); err != nil {
			return provisioning{}, unavailable(client, "the new key could not be stored", err)
		}
		stored, err := p.keys(ctx, client)
		if err != nil {
			return provisioning{}, err
		}
		if stored.state != keysRing {
			return provisioning{}, unavailable(client, "the secret store does not hold the key it was given", nil)
		}
		created := stored.ring[0].kid == fresh.kid
		if created {
			p.log.InfoContext(ctx, "protect: created the data key of a client", "client", client.String(), "kid", fresh.kid)
		}
		return provisioning{ring: stored.ring, created: created}, nil
	})
	return out.ring, out.created, err
}

// newKey makes a key of 32 random bytes with a random id of 12 hexadecimal digits. The id is random
// so that a key made after an erasure never shares the id of the destroyed one: what was sealed
// under the old key then reads as erased, not as malformed.
func (p *Protector) newKey() (ringKey, error) {
	id := make([]byte, 6)
	if err := p.random(id); err != nil {
		return ringKey{}, err
	}
	key := make([]byte, keyLength)
	if err := p.random(key); err != nil {
		return ringKey{}, err
	}
	return ringKey{kid: hex.EncodeToString(id), key: key}, nil
}

// text returns the plaintext of a value, which must be UTF-8.
func text(v string) (string, error) {
	if !utf8.ValidString(v) {
		return "", ErrNotText
	}
	return v, nil
}

// Seal encrypts a value of a field for the client of cx and returns the sealed text,
// "fwp1.<kid>.<data>", to store in a text column (or to put in an event: contract section 9). It is
// 28 bytes longer than the plaintext before its base64url encoding. Sealing the same value twice
// gives two different texts.
//
// The first protected write of a client creates its key when the secret store can be written to.
// The error wraps [ErrNoKey] (no key and a store that cannot be written to), [ErrErased] (the key
// was destroyed) or [ErrUnavailable] (the key could not be read or made now); in each case nothing
// was sealed and the caller stores nothing: never the plaintext instead.
func (p *Protector) Seal(ctx context.Context, cx fw.Context, f Field, v Value) (string, error) {
	spec, client, err := p.check(cx, f)
	if err != nil {
		return "", err
	}
	plaintext, err := text(v.Reveal())
	if err != nil {
		return "", err
	}
	sealed, err := p.seal(ctx, client, spec, plaintext)
	p.count(opSeal, outcomeOf(err))
	return sealed, err
}

func (p *Protector) seal(ctx context.Context, client fw.ClientID, spec *fieldSpec, plaintext string) (string, error) {
	ring, _, err := p.writeKeys(ctx, client)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, nonceSize)
	if err := p.random(nonce); err != nil {
		return "", unavailable(client, "no random bytes for a nonce", err)
	}
	sealed, err := sealText(ring[0], client.String(), spec.label, nonce, []byte(plaintext))
	if err != nil {
		return "", unavailable(client, "the field's key could not be derived", err)
	}
	return sealed, nil
}

// Open decrypts a sealed text of a field for the client of cx. The client and the field come from
// the caller, never from the text: a text sealed for another client or another field does not open.
//
// The result is [Opened] with the value, or [Erased] when the client's key is gone or the key the
// text was sealed under is no longer in the ring: an expected outcome. The error wraps
// [ErrUnavailable] (the key could not be read now: answer 503 or retry) or [ErrMalformed] (the text
// is not a sealed text of this field and client, or was altered; nothing of it is returned). Open
// never creates a key.
func (p *Protector) Open(ctx context.Context, cx fw.Context, f Field, sealed string) (Opening, error) {
	spec, client, err := p.check(cx, f)
	if err != nil {
		return nil, err
	}
	opening, err := p.open(ctx, client, spec, sealed)
	if err != nil {
		p.count(opOpen, outcomeOf(err))
		return nil, err
	}
	switch opening.(type) {
	case Opened:
		p.count(opOpen, "ok")
	case Erased:
		p.count(opOpen, "erased")
	}
	return opening, nil
}

func (p *Protector) open(ctx context.Context, client fw.ClientID, spec *fieldSpec, sealed string) (Opening, error) {
	kid, data, ok := parseSealed(sealed)
	if !ok {
		return nil, p.malformed(ctx, client, spec, "the text is not fwp1.<kid>.<data>")
	}
	ring, err := p.readKeys(ctx, client)
	if err != nil {
		return nil, err
	}
	k, ok := byKid(ring, kid)
	if !ok {
		return Erased{}, nil // no key at all, a destroyed key, or a key retired from the ring
	}
	plaintext, ok := openData(k, client.String(), spec.label, data)
	if !ok {
		return nil, p.malformed(ctx, client, spec, "the text does not open for this client and field under its key")
	}
	if !utf8.Valid(plaintext) {
		return nil, p.malformed(ctx, client, spec, "the opened value is not UTF-8")
	}
	return Opened{Value: NewValue(string(plaintext))}, nil
}

// malformed logs at ERROR, without the text, and returns the error.
func (p *Protector) malformed(ctx context.Context, client fw.ClientID, spec *fieldSpec, reason string) error {
	p.log.ErrorContext(ctx, "protect: a stored text is not a sealed text of this field and client",
		"client", client.String(), "field", spec.label, "reason", reason)
	return fmt.Errorf("%w: client %s, field %s: %s", ErrMalformed, client, spec.label, reason)
}

// Index returns the equality-index value of a value of a field for the client of cx, to store in an
// indexed column of its own beside the sealed text: "<kid>.<base64url of HMAC-SHA-256>" of the
// normalised value ([Normalise]) under the field's index key of the client's current key.
//
// Within one client two rows with the same value have the same index value, so anyone who can read
// the column can count how often a value occurs: index values that are close to unique (an identity
// number, an e-mail address), never values with few possibilities. Like [Protector.Seal] it is a
// write: it creates the client's key when there is none, and fails with the same errors.
func (p *Protector) Index(ctx context.Context, cx fw.Context, f Field, v Value) (string, error) {
	spec, client, err := p.check(cx, f)
	if err != nil {
		return "", err
	}
	normalised, err := text(spec.normalise(v.Reveal()))
	if err != nil {
		return "", err
	}
	ring, _, err := p.writeKeys(ctx, client)
	var value string
	if err == nil {
		if value, err = indexText(ring[0], spec.label, normalised); err != nil {
			err = unavailable(client, "the field's index key could not be derived", err)
		}
	}
	p.count(opIndex, outcomeOf(err))
	return value, err
}

// SearchValues returns the index values a search for a value of a field matches, for the client of
// cx: one under every key of the ring, the current key's first, so that a search keeps working
// while a rotation is under way. Match the index column against any of them
// (WHERE identity_index = ANY($1)). It is empty when the client has no key or its key was destroyed:
// nothing can match. It never creates a key. The error wraps [ErrUnavailable].
func (p *Protector) SearchValues(ctx context.Context, cx fw.Context, f Field, v Value) ([]string, error) {
	spec, client, err := p.check(cx, f)
	if err != nil {
		return nil, err
	}
	normalised, err := text(spec.normalise(v.Reveal()))
	if err != nil {
		return nil, err
	}
	ring, err := p.readKeys(ctx, client)
	if err != nil {
		p.count(opIndex, outcomeOf(err))
		return nil, err
	}
	out := make([]string, 0, len(ring))
	for _, k := range ring {
		value, err := indexText(k, spec.label, normalised)
		if err != nil {
			err = unavailable(client, "the field's index key could not be derived", err)
			p.count(opIndex, outcomeOf(err))
			return nil, err
		}
		out = append(out, value)
	}
	if len(out) == 0 {
		p.count(opIndex, "erased")
		return nil, nil
	}
	p.count(opIndex, "ok")
	return out, nil
}

// NeedsReseal reports whether a sealed text of the client of cx was sealed under a key that is
// still in the ring but is no longer the current one: a rotation sweep opens and seals each such
// row again (and recomputes its index value). It is false for a text under the current key, and for
// a text that can no longer be opened (the key was retired or destroyed): there is nothing to
// re-seal. The error wraps [ErrMalformed] for a text that is not fwp1.<kid>.<data>, or
// [ErrUnavailable].
func (p *Protector) NeedsReseal(ctx context.Context, cx fw.Context, sealed string) (bool, error) {
	if cx.IsZero() {
		return false, errors.New("protect: the zero Context: the client of a protected value comes from the caller's Context")
	}
	kid, _, ok := parseSealed(sealed)
	if !ok {
		return false, fmt.Errorf("%w: client %s: the text is not fwp1.<kid>.<data>", ErrMalformed, cx.Client())
	}
	ring, err := p.readKeys(ctx, cx.Client())
	if err != nil {
		return false, err
	}
	if len(ring) == 0 || ring[0].kid == kid {
		return false, nil
	}
	_, known := byKid(ring, kid)
	return known, nil
}

// Provision makes sure the client of cx has a key, ahead of its first protected write (tenant
// onboarding). Calling it is never required: the first [Protector.Seal] does the same. The error
// wraps [ErrNoKey], [ErrErased] or [ErrUnavailable], as for Seal.
func (p *Protector) Provision(ctx context.Context, cx fw.Context) (Provisioned, error) {
	if cx.IsZero() {
		return Provisioned{}, errors.New("protect: the zero Context: the client whose key is made comes from the caller's Context")
	}
	ring, created, err := p.writeKeys(ctx, cx.Client())
	if err != nil {
		return Provisioned{}, err
	}
	return Provisioned{KeyID: ring[0].kid, Created: created}, nil
}

// Destroy destroys the key of the client of cx: it replaces the client's secret with the marker
// "erased:<instant>" and drops the key from this process's cache. Every protected value of the
// client then reads as [Erased], here at once and on other replicas when their secret cache lets go
// of the ring, without a row being touched; and nothing can be written for the client
// ([ErrErased]) until an operator removes the marker. Export what must be kept before calling it.
//
// The result carries the two instants of an erasure record. Calling it again changes nothing and
// returns the first instant with Already set. A client that never had a key gets the marker too.
// The error wraps [ErrReadOnly] when the secret store cannot be written to (the key is then removed
// by hand) or [ErrUnavailable]. When the key is an AWS reference the marker replaces the reference,
// not the secret in AWS: an operator deletes that.
func (p *Protector) Destroy(ctx context.Context, cx fw.Context) (Destroyed, error) {
	if cx.IsZero() {
		return Destroyed{}, errors.New("protect: the zero Context: the client whose key is destroyed comes from the caller's Context")
	}
	client := cx.Client()
	if !p.writable || p.lock == nil {
		return Destroyed{}, fmt.Errorf("%w: client %s, secret %s", ErrReadOnly, client, p.ref)
	}
	return held(ctx, p, client, func(ctx context.Context) (Destroyed, error) {
		// decide on what the store holds, not on what this process remembers
		if err := p.resolver.Evict(client, p.ref); err != nil {
			return Destroyed{}, unavailable(client, "the secret store could not be read", err)
		}
		ks, err := p.keys(ctx, client)
		if err != nil {
			return Destroyed{}, err
		}
		if ks.state == keysErased && !ks.erasedAt.IsZero() {
			return Destroyed{At: ks.erasedAt, CompleteAfter: ks.erasedAt.Add(ErasureWait), Already: true}, nil
		}
		if err := ctx.Err(); err != nil {
			return Destroyed{}, err
		}
		at := p.clock.Now().UTC().Truncate(time.Second)
		if err := p.resolver.Put(ctx, client, p.ref, config.NewSecret(formatMarker(at))); err != nil {
			return Destroyed{}, unavailable(client, "the erasure marker could not be stored", err)
		}
		kids := make([]string, 0, len(ks.ring))
		for _, k := range ks.ring {
			kids = append(kids, k.kid)
		}
		p.log.InfoContext(ctx, "protect: destroyed the data key of a client", "client", client.String(), "kids", kids,
			"destroyed_at", at.Format(markerLayout), "complete_after", at.Add(ErasureWait).Format(markerLayout))
		return Destroyed{At: at, CompleteAfter: at.Add(ErasureWait)}, nil
	})
}
