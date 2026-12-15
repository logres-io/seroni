package protect_test

import (
	"context"
	"encoding/base64"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/secrets"
)

const (
	number  = "8001015009087"
	address = "zoe@example.com"
)

// kidOf returns the key id a sealed text or an index value names.
func kidOf(t *testing.T, text string) string {
	t.Helper()
	parts := strings.Split(text, ".")
	switch len(parts) {
	case 3:
		return parts[1]
	case 2:
		return parts[0]
	}
	t.Fatalf("neither a sealed text nor an index value: %d parts", len(parts))
	return ""
}

// --- sealing and opening -------------------------------------------------------------------------

func TestAValueIsSealedForItsClientAndFieldAndOpensAgain(t *testing.T) {
	t.Parallel()
	_, r := one(t)
	cx := fw.ContextFor(acme)

	sealed, err := r.p.Seal(t.Context(), cx, IdentityNumber, protect.NewValue(number))
	if err != nil {
		t.Fatal(err)
	}
	opening, err := r.p.Open(t.Context(), cx, IdentityNumber, sealed)
	if err != nil {
		t.Fatal(err)
	}
	switch o := opening.(type) {
	case protect.Opened:
		if o.Value.Reveal() != number {
			t.Fatal("another value came back")
		}
	case protect.Erased:
		t.Fatal("erased")
	}

	// the stored form: fwp1.<kid>.<base64url of nonce, ciphertext and tag>, 28 bytes longer
	parts := strings.Split(sealed, ".")
	if len(parts) != 3 || parts[0] != "fwp1" {
		t.Fatalf("stored form %q", sealed)
	}
	data, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(data) != len(number)+28 {
		t.Fatalf("data of %d bytes: %v", len(data), err)
	}
	if strings.Contains(sealed, number) || strings.Contains(string(data), number) {
		t.Fatal("the plaintext is in the sealed text")
	}
	// a random nonce: the same value sealed twice gives two texts, and both open
	again := r.seal(acme, IdentityNumber, number)
	if again == sealed {
		t.Fatal("two seals of one value gave one text")
	}
	r.mustOpen(acme, IdentityNumber, again, "opened:"+number)
	r.noLeak(number, sealed, parts[2])
	if r.count("seal", "ok") != 2 || r.count("open", "ok") != 2 {
		t.Fatalf("metrics: seal %v open %v", r.count("seal", "ok"), r.count("open", "ok"))
	}
}

func TestASealedTextMovedToAnotherClientOrFieldDoesNotOpen(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	sealed := r.seal(acme, IdentityNumber, number)
	// the other client has a key of its own, under another key id: the text names a key that client
	// does not have, so it reads as erased there. Nothing of the plaintext comes back.
	r.seal(globex, IdentityNumber, "7506125800086")
	r.mustOpen(globex, IdentityNumber, sealed, "erased")
	// even when the other client holds the very same key the text does not open: the client and the
	// field are bound into it
	for _, c := range []struct {
		name   string
		client fw.ClientID
		field  protect.Field
		ring   string
	}{
		{"another field of the same client", acme, Email, ""},
		{"another client holding the same key", globex, IdentityNumber, f.keys.ring(acme)},
		{"another field of another client holding the same key", globex, Name, f.keys.ring(acme)},
	} {
		if c.ring != "" {
			f.keys.Set(c.client, keyName, c.ring)
		}
		got, err := r.open(c.client, c.field, sealed)
		if !errors.Is(err, protect.ErrMalformed) || got != "" {
			t.Errorf("%s: got %q %v, want malformed", c.name, got, err)
		}
		if err != nil && (strings.Contains(err.Error(), sealed) || strings.Contains(err.Error(), number)) {
			t.Errorf("%s: the error carries the text", c.name)
		}
	}
	// logged at ERROR, with the client and the field, without the text
	logs := r.logs.String()
	if !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "field=customer.email") || !strings.Contains(logs, "client=globex") {
		t.Fatalf("the refusal is not logged:\n%s", logs)
	}
	r.noLeak(number, sealed, strings.Split(sealed, ".")[2])
	if r.count("open", "malformed") != 3 {
		t.Fatalf("malformed counted %v times", r.count("open", "malformed"))
	}
	// and it still opens where it belongs
	r.mustOpen(acme, IdentityNumber, sealed, "opened:"+number)
}

func TestAnAlteredTextDoesNotOpen(t *testing.T) {
	t.Parallel()
	_, r := one(t)
	sealed := r.seal(acme, IdentityNumber, number)
	parts := strings.Split(sealed, ".")
	data, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatal(err)
	}
	for i := range data { // every byte: the nonce, the ciphertext and the tag
		altered := slices.Clone(data)
		altered[i] ^= 0x80
		text := parts[0] + "." + parts[1] + "." + base64.RawURLEncoding.EncodeToString(altered)
		if got, err := r.open(acme, IdentityNumber, text); !errors.Is(err, protect.ErrMalformed) || got != "" {
			t.Fatalf("byte %d altered: got %q %v", i, got, err)
		}
	}
	for _, text := range []string{
		"", number, "fwp1." + parts[1], sealed + ".x", "fwp2." + parts[1] + "." + parts[2], sealed + "=",
		parts[0] + "." + parts[1] + "." + parts[2][:len(parts[2])-4], // cut short: the tag no longer fits
	} {
		if got, err := r.open(acme, IdentityNumber, text); !errors.Is(err, protect.ErrMalformed) || got != "" {
			t.Errorf("%q: got %q %v", text, got, err)
		}
	}
	r.noLeak(number)
}

func TestWhatIsNotADeclaredFieldATextOrAClientIsRefused(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)
	undeclared := protect.NewField("customer.undeclared")
	// a second value with a declared label is still not the declared field
	lookalike := protect.NewField("customer.email")
	for _, field := range []protect.Field{{}, undeclared, lookalike} {
		if _, err := r.p.Seal(ctx, cx, field, protect.NewValue(number)); !errors.Is(err, protect.ErrUnknownField) {
			t.Errorf("seal with %q: %v", field.Label(), err)
		}
		if _, err := r.p.Open(ctx, cx, field, "fwp1.k1.AAAA"); !errors.Is(err, protect.ErrUnknownField) {
			t.Errorf("open with %q: %v", field.Label(), err)
		}
		if _, err := r.p.Index(ctx, cx, field, protect.NewValue(number)); !errors.Is(err, protect.ErrUnknownField) {
			t.Errorf("index with %q: %v", field.Label(), err)
		}
		if _, err := r.p.SearchValues(ctx, cx, field, protect.NewValue(number)); !errors.Is(err, protect.ErrUnknownField) {
			t.Errorf("search with %q: %v", field.Label(), err)
		}
	}
	notText := protect.NewValue("caf\xe9")
	if _, err := r.p.Seal(ctx, cx, Name, notText); !errors.Is(err, protect.ErrNotText) {
		t.Errorf("seal of bytes that are not UTF-8: %v", err)
	}
	if _, err := r.p.Index(ctx, cx, Name, notText); !errors.Is(err, protect.ErrNotText) {
		t.Errorf("index of bytes that are not UTF-8: %v", err)
	}
	if _, err := r.p.SearchValues(ctx, cx, Name, notText); !errors.Is(err, protect.ErrNotText) {
		t.Errorf("search of bytes that are not UTF-8: %v", err)
	}
	var zero fw.Context
	if _, err := r.p.Seal(ctx, zero, Name, protect.NewValue("x")); err == nil {
		t.Error("seal without a client")
	}
	if _, err := r.p.Open(ctx, zero, Name, "fwp1.k1.AAAA"); err == nil {
		t.Error("open without a client")
	}
	if _, err := r.p.NeedsReseal(ctx, zero, "fwp1.k1.AAAA"); err == nil {
		t.Error("needs-reseal without a client")
	}
	if _, err := r.p.Provision(ctx, zero); err == nil {
		t.Error("provision without a client")
	}
	if _, err := r.p.Destroy(ctx, zero); err == nil {
		t.Error("destroy without a client")
	}
	// none of it reached the secret store or made a key
	if f.keys.finds.Load() != 0 || f.keys.puts.Load() != 0 {
		t.Fatalf("the store was called: %d finds, %d puts", f.keys.finds.Load(), f.keys.puts.Load())
	}
}

// --- keys: provisioning --------------------------------------------------------------------------

func TestTheFirstProtectedWriteCreatesTheClientsKeyAndNeverOverwritesIt(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	if f.keys.ring(acme) != "" {
		t.Fatal("a key before the first write")
	}
	// an open never creates a key: a value that cannot be opened is erased
	r.mustOpen(acme, IdentityNumber, "fwp1.k1."+strings.Repeat("A", 40), "erased")
	if values, err := r.p.SearchValues(t.Context(), fw.ContextFor(acme), IdentityNumber, protect.NewValue(number)); err != nil || values != nil {
		t.Fatalf("a search for a client without a key: %v %v", values, err)
	}
	if f.keys.puts.Load() != 0 || f.keys.ring(acme) != "" {
		t.Fatal("a read created a key")
	}

	sealed := r.seal(acme, IdentityNumber, number)
	ring := f.keys.ring(acme)
	outcome, kids, _ := protect.ReadSecret(ring)
	if outcome != "ring" || len(kids) != 1 || kids[0] != kidOf(t, sealed) {
		t.Fatalf("the store holds %s %v, the text names %s", outcome, kids, kidOf(t, sealed))
	}
	material := strings.TrimPrefix(ring, kids[0]+":")
	if key, err := base64.RawURLEncoding.DecodeString(material); err != nil || len(key) != 32 {
		t.Fatalf("the key is %d bytes: %v", len(key), err)
	}
	// logged at INFO with the client and the kid, never the key
	logs := r.logs.String()
	if !strings.Contains(logs, "level=INFO") || !strings.Contains(logs, "created the data key") ||
		!strings.Contains(logs, "client=acme") || !strings.Contains(logs, "kid="+kids[0]) {
		t.Fatalf("provisioning is not logged:\n%s", logs)
	}
	r.noLeak(material, ring, number)

	// every later write works with that key; nothing is written again
	r.seal(acme, Email, address)
	r.seal(acme, IdentityNumber, "7506125800086")
	if got, err := r.p.Provision(t.Context(), fw.ContextFor(acme)); err != nil || got.Created || got.KeyID != kids[0] {
		t.Fatalf("provision of a client with a key: %+v %v", got, err)
	}
	if f.keys.puts.Load() != 1 || f.keys.ring(acme) != ring {
		t.Fatalf("the key was written %d times", f.keys.puts.Load())
	}
	// each client has its own
	r.seal(globex, IdentityNumber, number)
	if other := f.keys.ring(globex); other == "" || other == ring {
		t.Fatal("two clients share a key")
	}
}

func TestAKeyCanBeMadeAheadOfTheFirstWrite(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	cx := fw.ContextFor(acme)

	made, err := r.p.Provision(t.Context(), cx)
	if err != nil || !made.Created || made.KeyID == "" {
		t.Fatalf("%+v %v", made, err)
	}
	again, err := r.p.Provision(t.Context(), cx)
	if err != nil || again.Created || again.KeyID != made.KeyID {
		t.Fatalf("%+v %v", again, err)
	}
	if kidOf(t, r.seal(acme, IdentityNumber, number)) != made.KeyID || f.keys.puts.Load() != 1 {
		t.Fatal("the write did not use the key made ahead")
	}
}

func TestAStoreThatCannotBeReachedCreatesNoKeyAndIsUnavailable(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)
	sealed := r.seal(globex, IdentityNumber, number)
	f.keys.failFind.Store(true)

	// a client without a key: "no key" is not certain, so nothing is created
	if got, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) || got != "" {
		t.Fatalf("seal: %q %v", got, err)
	}
	if got, err := r.p.Index(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) || got != "" {
		t.Fatalf("index: %q %v", got, err)
	}
	if _, err := r.p.Provision(ctx, cx); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("provision: %v", err)
	}
	if _, err := r.p.Destroy(ctx, cx); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("destroy: %v", err)
	}
	if f.keys.puts.Load() != 1 || f.keys.ring(acme) != "" { // the one put is globex's key, before the failure
		t.Fatalf("a key was created while the store could not be read: %d puts", f.keys.puts.Load())
	}
	// a client with a key: unavailable, never erased, never a fallback
	if got, err := r.open(globex, IdentityNumber, sealed); !errors.Is(err, protect.ErrUnavailable) || got != "" {
		t.Fatalf("open: %q %v", got, err)
	}
	if got, err := r.p.SearchValues(ctx, fw.ContextFor(globex), IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) || got != nil {
		t.Fatalf("search: %v %v", got, err)
	}
	if _, err := r.p.NeedsReseal(ctx, fw.ContextFor(globex), sealed); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("needs-reseal: %v", err)
	}
	if r.count("seal", "unavailable") != 1 || r.count("open", "unavailable") != 1 || r.count("index", "unavailable") != 2 {
		t.Fatalf("metrics: %v %v %v", r.count("seal", "unavailable"), r.count("open", "unavailable"), r.count("index", "unavailable"))
	}

	// the store is back: everything works again, and the client's first write makes its key
	f.keys.failFind.Store(false)
	r.mustOpen(globex, IdentityNumber, sealed, "opened:"+number)
	r.mustOpen(acme, IdentityNumber, r.seal(acme, IdentityNumber, number), "opened:"+number)
}

func TestAStoreThatRefusesOrCannotBeWrittenIsUnavailable(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)

	// a refusal (the property is not a secret) is not "no such secret": nothing is created, and
	// nothing reads as erased
	f.keys.refuse.Store(true)
	if _, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("seal on a refusal: %v", err)
	}
	if got, err := r.open(acme, IdentityNumber, "fwp1.k1."+strings.Repeat("A", 40)); !errors.Is(err, protect.ErrUnavailable) || got != "" {
		t.Fatalf("open on a refusal: %q %v", got, err)
	}
	f.keys.refuse.Store(false)

	// the write of the new key fails: the value is not sealed, and not stored in any other form
	f.keys.failPut.Store(true)
	if got, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) || got != "" {
		t.Fatalf("seal when the key cannot be stored: %q %v", got, err)
	}
	if f.keys.ring(acme) != "" {
		t.Fatal("a key in the store after a failed write")
	}
	f.keys.failPut.Store(false)
	r.mustOpen(acme, IdentityNumber, r.seal(acme, IdentityNumber, number), "opened:"+number)
	r.noLeak(number)
}

func TestTwoConcurrentFirstWritesEndWithOneKey(t *testing.T) {
	t.Parallel()
	f := newFleet()
	replicas := []*replica{f.replica(t, setup{}), f.replica(t, setup{}), f.replica(t, setup{})}
	const perReplica = 8
	type sealedBy struct {
		text string
		err  error
	}
	results := make([]sealedBy, len(replicas)*perReplica)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i, r := range replicas {
		for j := range perReplica {
			wg.Go(func() {
				<-start
				text, err := r.p.Seal(t.Context(), fw.ContextFor(acme), IdentityNumber, protect.NewValue(number))
				results[i*perReplica+j] = sealedBy{text: text, err: err}
			})
		}
	}
	close(start)
	wg.Wait()

	outcome, kids, _ := protect.ReadSecret(f.keys.ring(acme))
	if outcome != "ring" || len(kids) != 1 {
		t.Fatalf("the store holds %s %v", outcome, kids)
	}
	if f.keys.puts.Load() != 1 {
		t.Fatalf("the key was written %d times", f.keys.puts.Load())
	}
	for i, res := range results {
		if res.err != nil {
			t.Fatalf("write %d: %v", i, res.err)
		}
		if kidOf(t, res.text) != kids[0] {
			t.Fatalf("write %d was sealed under %s, the key is %s", i, kidOf(t, res.text), kids[0])
		}
		// every replica opens what any replica sealed
		replicas[(i+1)%len(replicas)].mustOpen(acme, IdentityNumber, res.text, "opened:"+number)
	}
	created := 0
	for _, r := range replicas {
		created += strings.Count(r.logs.String(), "created the data key")
	}
	if created != 1 {
		t.Fatalf("%d replicas say they created the key", created)
	}
}

func TestWithoutTheLockNoKeyIsCreated(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)

	// the lock store is down
	f.locks.fail.Store(true)
	if _, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("seal with the lock store down: %v", err)
	}
	if _, err := r.p.Destroy(ctx, cx); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("destroy with the lock store down: %v", err)
	}
	f.locks.fail.Store(false)

	// another replica holds the client's lock and does not let go in time
	key, err := locks.ClientKey(acme, "fw-protect:"+keyName)
	if err != nil {
		t.Fatal(err)
	}
	acq, err := r.lock.TryAcquire(ctx, key, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	other, ok := acq.(locks.Acquired)
	if !ok {
		t.Fatal("the lock is not free")
	}
	r.p.SetLockTimes(time.Second, 0)
	if _, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("seal while another holds the lock: %v", err)
	}
	if f.keys.puts.Load() != 0 || f.keys.ring(acme) != "" {
		t.Fatal("a key was created without the lock")
	}
	// another client is not held up
	r.seal(globex, IdentityNumber, number)
	if _, err := r.lock.Release(ctx, other.Lease); err != nil {
		t.Fatal(err)
	}
	r.mustOpen(acme, IdentityNumber, r.seal(acme, IdentityNumber, number), "opened:"+number)
}

func TestASecretThatIsNotAKeyRingIsUnavailableAndIsNotOverwritten(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)
	const broken = "k1:" + testKey1 + ",k1:" + testKey0 // one kid twice
	f.keys.Set(acme, keyName, broken)

	if _, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("seal: %v", err)
	}
	if got, err := r.open(acme, IdentityNumber, "fwp1.k1."+strings.Repeat("A", 40)); !errors.Is(err, protect.ErrUnavailable) || got != "" {
		t.Fatalf("open: %q %v", got, err)
	}
	if f.keys.ring(acme) != broken || f.keys.puts.Load() != 0 {
		t.Fatal("the secret was overwritten")
	}
	logs := r.logs.String()
	if !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "neither a key ring nor an erasure marker") {
		t.Fatalf("not logged:\n%s", logs)
	}
	r.noLeak(testKey0, testKey1, broken)
	// the reason an operator reads names a kid at most
	for _, text := range []string{broken, "k1:" + testKey1[:20], "nonsense", "k1:" + testKey1 + ","} {
		if msg := protect.RingError(text); msg == "" || strings.Contains(msg, testKey1[:20]) || strings.Contains(msg, testKey0) {
			t.Errorf("the refusal of a broken ring reads %q", msg)
		}
	}
}

func TestAStoreThatCannotBeWrittenToIsProvisionedByHand(t *testing.T) {
	t.Parallel()
	f := newFleet()
	env := map[string]string{"CLIENT_SECRET_GLOBEX__DATA_KEY": "k1:" + testKey1}
	// no lock is needed: nothing is ever created
	r := f.replica(t, setup{env: env, store: secrets.Env("CLIENT_SECRET_"), noLock: true})
	ctx := t.Context()

	// a client the operator gave a key
	sealed := r.seal(globex, IdentityNumber, number)
	if kidOf(t, sealed) != "k1" {
		t.Fatalf("sealed under %s", kidOf(t, sealed))
	}
	r.mustOpen(globex, IdentityNumber, sealed, "opened:"+number)

	// a client without one: NO_KEY on a write, erased on a read, and nothing in plaintext
	cx := fw.ContextFor(acme)
	if got, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrNoKey) || got != "" {
		t.Fatalf("seal: %q %v", got, err)
	}
	if got, err := r.p.Index(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrNoKey) || got != "" {
		t.Fatalf("index: %q %v", got, err)
	}
	if _, err := r.p.Provision(ctx, cx); !errors.Is(err, protect.ErrNoKey) {
		t.Fatalf("provision: %v", err)
	}
	r.mustOpen(acme, IdentityNumber, sealed, "erased")
	if r.count("seal", "no_key") != 1 || r.count("index", "no_key") != 1 {
		t.Fatalf("metrics: %v %v", r.count("seal", "no_key"), r.count("index", "no_key"))
	}
	// the key cannot be destroyed through the framework either
	if _, err := r.p.Destroy(ctx, fw.ContextFor(globex)); !errors.Is(err, protect.ErrReadOnly) {
		t.Fatalf("destroy: %v", err)
	}
	r.mustOpen(globex, IdentityNumber, sealed, "opened:"+number)
	r.noLeak(testKey1, number)
}

// --- erasure -------------------------------------------------------------------------------------

func TestDestroyingAClientsKeyErasesItsValuesAndRefusesWrites(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)
	sealed := r.seal(acme, IdentityNumber, number)
	index, err := r.p.Index(ctx, cx, IdentityNumber, protect.NewValue(number))
	if err != nil {
		t.Fatal(err)
	}
	theirs := r.seal(globex, IdentityNumber, number)
	oldRing := f.keys.ring(acme)

	destroyed, err := r.p.Destroy(ctx, cx)
	if err != nil {
		t.Fatal(err)
	}
	// the two instants of an erasure record: when the key was destroyed here, and the date after
	// which no copy of it can exist
	at := time.Date(2026, 12, 3, 10, 15, 30, 0, time.UTC)
	if destroyed.Already || !destroyed.At.Equal(at) || !destroyed.CompleteAfter.Equal(at.Add(30*24*time.Hour)) {
		t.Fatalf("%+v", destroyed)
	}
	if destroyed.CompleteAfter.Sub(destroyed.At) != protect.ErasureWait {
		t.Fatal("the wait is not ErasureWait")
	}
	// the key is gone from the store; the marker is in its place
	if got := f.keys.ring(acme); got != "erased:2026-12-03T10:15:30Z" {
		t.Fatalf("the store holds %q", got)
	}

	// reading: erased, an expected outcome and not an error
	opening, err := r.p.Open(ctx, cx, IdentityNumber, sealed)
	if err != nil {
		t.Fatal(err)
	}
	if _, erased := opening.(protect.Erased); !erased {
		t.Fatalf("opened as %T", opening)
	}
	if values, err := r.p.SearchValues(ctx, cx, IdentityNumber, protect.NewValue(number)); err != nil || len(values) != 0 {
		t.Fatalf("search: %v %v (the stored index value was %s)", values, err, index)
	}
	if again, err := r.p.NeedsReseal(ctx, cx, sealed); err != nil || again {
		t.Fatalf("needs-reseal: %v %v", again, err)
	}

	// writing: ERASED; the client is not started again under a fresh key
	if got, err := r.p.Seal(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrErased) || got != "" {
		t.Fatalf("seal: %q %v", got, err)
	}
	if got, err := r.p.Index(ctx, cx, IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrErased) || got != "" {
		t.Fatalf("index: %q %v", got, err)
	}
	if _, err := r.p.Provision(ctx, cx); !errors.Is(err, protect.ErrErased) {
		t.Fatalf("provision: %v", err)
	}
	if got := f.keys.ring(acme); got != "erased:2026-12-03T10:15:30Z" {
		t.Fatalf("after the refused writes the store holds %q", got)
	}
	if r.count("open", "erased") != 1 || r.count("seal", "erased") != 1 || r.count("index", "erased") != 2 {
		t.Fatalf("metrics: %v %v %v", r.count("open", "erased"), r.count("seal", "erased"), r.count("index", "erased"))
	}

	// destroying again changes nothing and returns the first instant
	f.clock.Advance(48 * time.Hour)
	again, err := r.p.Destroy(ctx, cx)
	if err != nil || !again.Already || !again.At.Equal(at) || !again.CompleteAfter.Equal(destroyed.CompleteAfter) {
		t.Fatalf("%+v %v", again, err)
	}
	// the other client is untouched
	r.mustOpen(globex, IdentityNumber, theirs, "opened:"+number)

	// logged at INFO with the client and the kid, never the key
	logs := r.logs.String()
	if !strings.Contains(logs, "destroyed the data key") || !strings.Contains(logs, "client=acme") || !strings.Contains(logs, kidOf(t, sealed)) {
		t.Fatalf("not logged:\n%s", logs)
	}
	r.noLeak(oldRing, strings.SplitN(oldRing, ":", 2)[1], number)

	// taking the client back is an operator's act: the marker is removed, the next write makes a new
	// key, and what was sealed under the destroyed key stays erased
	f.keys.Delete(acme, keyName)
	fresh := r.seal(acme, IdentityNumber, number)
	if kidOf(t, fresh) == kidOf(t, sealed) {
		t.Fatal("the new key has the id of the destroyed one")
	}
	r.mustOpen(acme, IdentityNumber, fresh, "opened:"+number)
	r.mustOpen(acme, IdentityNumber, sealed, "erased")
}

func TestAClientWithoutAKeyAndABrokenSecretCanBeErasedToo(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx := t.Context()
	// a client that never wrote a protected value: the marker still keeps a later write out
	if d, err := r.p.Destroy(ctx, fw.ContextFor(acme)); err != nil || d.Already {
		t.Fatalf("%+v %v", d, err)
	}
	if _, err := r.p.Seal(ctx, fw.ContextFor(acme), IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrErased) {
		t.Fatalf("seal: %v", err)
	}
	// a secret that is not a key ring is replaced by the marker
	f.keys.Set(globex, keyName, "nonsense")
	if d, err := r.p.Destroy(ctx, fw.ContextFor(globex)); err != nil || d.Already {
		t.Fatalf("%+v %v", d, err)
	}
	// a marker an operator wrote without an instant is given one
	f.keys.Set(globex, keyName, "erased:")
	f.clock.Advance(time.Hour)
	d, err := r.p.Destroy(ctx, fw.ContextFor(globex))
	if err != nil || d.Already || f.keys.ring(globex) != "erased:2026-12-03T11:15:30Z" {
		t.Fatalf("%+v %v, the store holds %q", d, err, f.keys.ring(globex))
	}
	// a marker that could not be stored is a failure, not an erasure
	f.keys.Set(globex, keyName, "k1:"+testKey1)
	f.keys.failPut.Store(true)
	if _, err := r.p.Destroy(ctx, fw.ContextFor(globex)); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("destroy when the marker cannot be stored: %v", err)
	}
}

func TestAnotherReplicaStopsOpeningWithinItsCacheTime(t *testing.T) {
	t.Parallel()
	f := newFleet()
	cache := secrets.DefaultCache() // five minutes, as the platform driver has by default
	here, there := f.replica(t, setup{cache: &cache}), f.replica(t, setup{cache: &cache})
	sealed := here.seal(acme, IdentityNumber, number)
	there.mustOpen(acme, IdentityNumber, sealed, "opened:"+number) // the other replica now holds the ring

	if _, err := here.p.Destroy(t.Context(), fw.ContextFor(acme)); err != nil {
		t.Fatal(err)
	}
	// here the key is dropped from the cache at once
	here.mustOpen(acme, IdentityNumber, sealed, "erased")
	if _, err := here.p.Seal(t.Context(), fw.ContextFor(acme), IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrErased) {
		t.Fatalf("seal here: %v", err)
	}
	// the other replica still holds the ring until its cache lets go of it
	there.mustOpen(acme, IdentityNumber, sealed, "opened:"+number)
	f.clock.Advance(5*time.Minute + time.Second)
	there.mustOpen(acme, IdentityNumber, sealed, "erased")
	if _, err := there.p.Seal(t.Context(), fw.ContextFor(acme), IdentityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrErased) {
		t.Fatalf("seal there: %v", err)
	}
}

// --- rotation and the equality index -------------------------------------------------------------

func TestRotationKeepsOldValuesReadableAndRetiringAKeyErasesThem(t *testing.T) {
	t.Parallel()
	f, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)
	f.keys.Set(acme, keyName, "k1:"+testKey1)
	old := r.seal(acme, IdentityNumber, number)
	oldIndex, err := r.p.Index(ctx, cx, IdentityNumber, protect.NewValue(number))
	if err != nil {
		t.Fatal(err)
	}

	// the operator puts a new key first in the ring; the old one stays
	f.keys.Set(acme, keyName, "k2:"+testKey2+",k1:"+testKey1)
	fresh := r.seal(acme, IdentityNumber, number)
	if kidOf(t, old) != "k1" || kidOf(t, fresh) != "k2" {
		t.Fatalf("sealed under %s then %s", kidOf(t, old), kidOf(t, fresh))
	}
	r.mustOpen(acme, IdentityNumber, old, "opened:"+number)
	r.mustOpen(acme, IdentityNumber, fresh, "opened:"+number)

	// a search matches rows indexed under either key while the rotation is under way
	values, err := r.p.SearchValues(ctx, cx, IdentityNumber, protect.NewValue(number))
	if err != nil || len(values) != 2 || kidOf(t, values[0]) != "k2" || values[1] != oldIndex {
		t.Fatalf("search values %v %v, the old index value is %s", values, err, oldIndex)
	}

	// the sweep: the framework says which sealed texts need sealing again
	for text, want := range map[string]bool{old: true, fresh: false} {
		if got, err := r.p.NeedsReseal(ctx, cx, text); err != nil || got != want {
			t.Fatalf("needs-reseal of a text under %s: %v %v", kidOf(t, text), got, err)
		}
	}
	opening, err := r.p.Open(ctx, cx, IdentityNumber, old)
	if err != nil {
		t.Fatal(err)
	}
	opened, ok := opening.(protect.Opened)
	if !ok {
		t.Fatal("the old value did not open")
	}
	resealed, err := r.p.Seal(ctx, cx, IdentityNumber, opened.Value)
	if err != nil {
		t.Fatal(err)
	}
	reindexed, err := r.p.Index(ctx, cx, IdentityNumber, opened.Value)
	if err != nil || reindexed != values[0] || kidOf(t, resealed) != "k2" {
		t.Fatalf("re-sealed under %s, re-indexed as %s: %v", kidOf(t, resealed), reindexed, err)
	}
	if _, err := r.p.NeedsReseal(ctx, cx, "not a sealed text"); !errors.Is(err, protect.ErrMalformed) {
		t.Fatalf("needs-reseal of something else: %v", err)
	}

	// retiring the old key: what is still sealed under it reads as erased, the rest stays
	f.keys.Set(acme, keyName, "k2:"+testKey2)
	r.mustOpen(acme, IdentityNumber, old, "erased")
	r.mustOpen(acme, IdentityNumber, resealed, "opened:"+number)
	if again, err := r.p.NeedsReseal(ctx, cx, old); err != nil || again {
		t.Fatalf("needs-reseal of a text whose key is gone: %v %v", again, err)
	}
	if values, err := r.p.SearchValues(ctx, cx, IdentityNumber, protect.NewValue(number)); err != nil || len(values) != 1 || values[0] != reindexed {
		t.Fatalf("search values after retiring: %v %v", values, err)
	}
	r.noLeak(testKey1, testKey2, number)
}

func TestEqualitySearchFindsARowWithoutThePlaintext(t *testing.T) {
	t.Parallel()
	_, r := one(t)
	ctx, cx := t.Context(), fw.ContextFor(acme)

	// what a row stores beside the sealed text
	stored, err := r.p.Index(ctx, cx, Email, protect.NewValue("Zoe@Example.com "))
	if err != nil {
		t.Fatal(err)
	}
	// what a search matches the column against: WHERE email_index = ANY($1)
	candidates, err := r.p.SearchValues(ctx, cx, Email, protect.NewValue(address))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(candidates, stored) {
		t.Fatalf("the search for %s does not match the stored index value", address)
	}

	// the field's normalising decides what is equal
	if got, _ := r.p.SearchValues(ctx, cx, Email, protect.NewValue("someone-else@example.com")); slices.Contains(got, stored) {
		t.Fatal("another address matches")
	}
	exact, err := r.p.Index(ctx, cx, Name, protect.NewValue("Zoe"))
	if err != nil {
		t.Fatal(err)
	}
	if other, _ := r.p.Index(ctx, cx, Name, protect.NewValue("zoe")); other == exact {
		t.Fatal("a field without normalising compared two different texts as equal")
	}
	// the same text in another field, or for another client, has another index value
	if other, _ := r.p.Index(ctx, cx, IdentityNumber, protect.NewValue(address)); other == stored {
		t.Fatal("two fields share an index value")
	}
	if other, _ := r.p.Index(ctx, fw.ContextFor(globex), Email, protect.NewValue(address)); strings.Split(other, ".")[1] == strings.Split(stored, ".")[1] {
		t.Fatal("two clients share an index value")
	}
	// <kid>.<base64url of 32 bytes>, and nothing of the value
	parts := strings.Split(stored, ".")
	if digest, err := base64.RawURLEncoding.DecodeString(parts[1]); len(parts) != 2 || err != nil || len(digest) != 32 {
		t.Fatalf("index value %q", stored)
	}
	if r.count("index", "ok") != 7 {
		t.Fatalf("index counted %v times", r.count("index", "ok"))
	}
	r.noLeak(address, "Zoe@Example.com")
}

// --- start-up ------------------------------------------------------------------------------------

func TestStartUpProblemsAreReportedTogether(t *testing.T) {
	t.Parallel()
	f := newFleet()
	_, err := f.start(t, setup{
		noLock: true,
		fields: []protect.Field{
			IdentityNumber, protect.NewField("customer.identity-number"), // one label twice
			protect.NewField("Customer.Name"), protect.NewField("customer"), protect.NewField("customer..name"),
			protect.NewField("customer." + strings.Repeat("n", 100)),
			{},
		},
	})
	se, ok := errors.AsType[*fw.StartupError](err)
	if !ok {
		t.Fatalf("%v", err)
	}
	text := se.Error()
	for _, want := range []string{
		"two protected fields have the label 'customer.identity-number'",
		`the label "Customer.Name" must match`, `the label "customer" must match`, `the label "customer..name" must match`,
		"at most 100 characters", "the zero Field",
		"can be written to", "protect.WithLock(lock)",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in:\n%s", want, text)
		}
	}
	if len(se.Problems) != 7 {
		t.Errorf("%d problems:\n%s", len(se.Problems), text)
	}

	// no secrets module: a key reference that names a store the resolver does not have
	_, err = f.start(t, setup{options: []protect.BuildOption{protect.KeyRef(secrets.MustParseRef("vault:data-key"))}})
	if err == nil || !strings.Contains(err.Error(), "no secrets module for the clients' keys") || !strings.Contains(err.Error(), "vault") {
		t.Fatalf("unknown store: %v", err)
	}
	if _, err = f.start(t, setup{options: []protect.BuildOption{protect.KeyRef(secrets.Ref{})}}); err == nil || !strings.Contains(err.Error(), "zero Ref") {
		t.Fatalf("zero ref: %v", err)
	}
}

func TestBuildNeedsTheSecretsResolverAndTheDeclaration(t *testing.T) {
	t.Parallel()
	app := fw.New("customers", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithConfigDir(t.TempDir()))
	pd := protect.Declare(app, IdentityNumber)
	if got := pd.Fields(); !slices.Equal(got, []string{"customer.identity-number"}) {
		t.Fatalf("fields %v", got)
	}
	_, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		if _, err := protect.Build(ctx, b, nil, nil); err == nil || !strings.Contains(err.Error(), "nil *Declared") {
			t.Errorf("without a declaration: %v", err)
		}
		_, err := protect.Build(ctx, b, pd, nil)
		return nil, err
	})
	if err == nil || !strings.Contains(err.Error(), "no secrets module") {
		t.Fatalf("%v", err)
	}
}

func TestAnotherSecretNameHoldsTheKeyWhenTold(t *testing.T) {
	t.Parallel()
	f := newFleet()
	r := f.replica(t, setup{options: []protect.BuildOption{protect.KeyRef(secrets.MustParseRef("keys:customer-data-key"))}})
	sealed := r.seal(acme, IdentityNumber, number)
	if _, ok := f.keys.Lookup(acme, "customer-data-key"); !ok || f.keys.ring(acme) != "" {
		t.Fatal("the key is not under the name given")
	}
	r.mustOpen(acme, IdentityNumber, sealed, "opened:"+number)
}

// --- an application's own tests ------------------------------------------------------------------

// TestAnApplicationTestsItsProtectedFieldsWithTheMemoryStores is how an application tests code that
// seals and opens: the memory secret store and the memory lock store, given where the service gives
// the platform driver and a shared lock store.
func TestAnApplicationTestsItsProtectedFieldsWithTheMemoryStores(t *testing.T) {
	t.Parallel()
	keys := secrets.NewMemoryStore()
	app := fw.New("customers", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithConfigDir(t.TempDir()))
	sd := secrets.Declare(app)
	ld := locks.Declare(app)
	pd := protect.Declare(app, IdentityNumber, Email)
	var p *protect.Protector
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		resolver, err := secrets.Build(ctx, b, sd, secrets.WithStore("keys", secrets.Memory(keys)))
		if err != nil {
			return nil, err
		}
		all, err := locks.Build(ctx, b, ld, locks.WithStore("main", locks.Memory()))
		if err != nil {
			return nil, err
		}
		lock, _ := all.Default()
		p, err = protect.Build(ctx, b, pd, resolver, protect.WithLock(lock))
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	if p == nil {
		t.Fatal("the module was not built")
	}
	cx := fw.ContextFor(acme)

	sealed, err := p.Seal(t.Context(), cx, IdentityNumber, protect.NewValue(number))
	if err != nil {
		t.Fatal(err)
	}
	// the test reads what the code under test stored: one key for the client
	if _, ok := keys.Lookup(acme, protect.DefaultKeyName); !ok {
		t.Fatal("no key in the store")
	}
	// and plays the operator: a client whose key is gone reads as erased
	keys.Delete(acme, protect.DefaultKeyName)
	opening, err := p.Open(t.Context(), cx, IdentityNumber, sealed)
	if _, erased := opening.(protect.Erased); err != nil || !erased {
		t.Fatalf("%T %v", opening, err)
	}
}
