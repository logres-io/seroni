package secrets

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
)

// Writer is the optional capability of a store that can also store a secret: the platform driver
// (flowcatalyst.PlatformSecrets) and the [MemoryStore] of tests have it; the env and file stores do
// not. A store is asked for it through [Resolver.Writable] and written through [Resolver.Put]; the
// cache in front of a store passes both on.
//
// It exists for the data-protection module, which stores a client's key ring on the first protected
// write and replaces it with a marker when the key is destroyed (data-protection contract sections 7
// and 8). An application's own credentials are set by an operator, not written through this.
type Writer interface {
	// Put stores value as the secret name of the client, replacing whatever is there. It returns an
	// error only when the store could not be written: a [*StoreError] whose message has no value.
	// After an error the caller must not assume the old value is still there.
	Put(ctx context.Context, client fw.ClientID, name string, value config.Secret) error
}

// ErrReadOnly is returned (wrapped) by [Resolver.Put] for a store that is not a [Writer].
var ErrReadOnly = errors.New("the secret store cannot be written to")

// writerOf returns the store's writing half, looking through the cache.
func writerOf(s Store) (Writer, bool) {
	if c, ok := s.(*cached); ok {
		s = c.inner
	}
	w, ok := s.(Writer)
	return w, ok
}

// Writable reports whether the store the reference names can be written to ([Writer]). The error is
// [ErrNoStore] or [ErrUnknownStore].
func (r *Resolver) Writable(ref Ref) (bool, error) {
	if ref.IsZero() {
		return false, fmt.Errorf("%w: the zero Ref", ErrInvalidName)
	}
	_, store, err := r.store(ref)
	if err != nil {
		return false, err
	}
	_, ok := writerOf(store)
	return ok, nil
}

// Put stores value as the secret the reference names for the client, replacing whatever is there,
// and drops the cached value of that secret in this process (other replicas keep theirs until their
// cache lets go of it). The client comes from the caller, never from the reference. The error wraps
// [ErrReadOnly] for a store that is not a [Writer], is [ErrNoStore] or [ErrUnknownStore], or is the
// store's [*StoreError]; an empty value is refused, because the stores read one as "no such secret".
func (r *Resolver) Put(ctx context.Context, client fw.ClientID, ref Ref, value config.Secret) error {
	if client.IsZero() {
		return fmt.Errorf("%w: the zero ClientID", ErrInvalidName)
	}
	if ref.IsZero() {
		return fmt.Errorf("%w: the zero Ref", ErrInvalidName)
	}
	if value.Reveal() == "" {
		return errors.New("a secret cannot be set to an empty value")
	}
	name, store, err := r.store(ref)
	if err != nil {
		return err
	}
	w, ok := writerOf(store)
	if !ok {
		return fmt.Errorf("%w: store %s", ErrReadOnly, name)
	}
	err = w.Put(ctx, client, ref.name, value)
	// whatever happened, the cached value may no longer be what the store holds
	store.Evict(client, ref.name)
	if err != nil {
		return err
	}
	if r.log.Enabled(ctx, slog.LevelDebug) {
		r.log.DebugContext(ctx, fmt.Sprintf("secret %s of client %s stored in store %s", ref.name, client, name))
	}
	return nil
}
