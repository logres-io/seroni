package secrets

import (
	"context"
	"fmt"
	"sync"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
)

// MemoryStore keeps secrets in the process: a store that can be written to ([Writer]), for tests and
// for running an application on a laptop. Everything in it is gone when the process ends, so
// [Memory] refuses to start it anywhere else. A test seeds it with Set, reads what the code under
// test stored with Lookup, and may share one MemoryStore between two applications to stand for two
// replicas of one service.
type MemoryStore struct {
	mu     sync.Mutex
	values map[memoryKey]string
}

type memoryKey struct{ client, name string }

// NewMemoryStore returns an empty store.
func NewMemoryStore() *MemoryStore { return &MemoryStore{values: map[memoryKey]string{}} }

// Set stores a secret, replacing what is there; an empty value removes it.
func (m *MemoryStore) Set(client fw.ClientID, name, value string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if value == "" {
		delete(m.values, memoryKey{client.String(), name})
		return
	}
	m.values[memoryKey{client.String(), name}] = value
}

// Delete removes a secret.
func (m *MemoryStore) Delete(client fw.ClientID, name string) { m.Set(client, name, "") }

// Lookup returns what the store holds, and false when it holds nothing.
func (m *MemoryStore) Lookup(client fw.ClientID, name string) (config.Secret, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.values[memoryKey{client.String(), name}]
	if !ok {
		return config.Secret{}, false
	}
	return config.NewSecret(v), true
}

// Find implements [Store].
func (m *MemoryStore) Find(_ context.Context, client fw.ClientID, name string) (Result, error) {
	if err := checkName(name); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidName, err)
	}
	if s, ok := m.Lookup(client, name); ok {
		return Found{Secret: s}, nil
	}
	return NotFound{}, nil
}

// Put implements [Writer].
func (m *MemoryStore) Put(_ context.Context, client fw.ClientID, name string, value config.Secret) error {
	if err := checkName(name); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidName, err)
	}
	m.Set(client, name, value.Reveal())
	return nil
}

// Evict implements [Store]; the store keeps no cache.
func (*MemoryStore) Evict(fw.ClientID, string) {}

// EvictAll implements [Store]; the store keeps no cache.
func (*MemoryStore) EvictAll() {}

// String names the store without its content.
func (*MemoryStore) String() string { return "MemorySecretStore" }

// MemoryFactory makes the memory store: see [Memory].
type MemoryFactory struct {
	store *MemoryStore
	cache CachePolicy
}

// Memory is the factory of a [MemoryStore], without a cache unless WithCache gives one. It is for
// tests and local development: [Build] fails unless APP_ENV is local or test, because a secret
// written to it (a client's data key, for one) does not survive the process.
func Memory(m *MemoryStore) MemoryFactory { return MemoryFactory{store: m, cache: NoCache()} }

// WithCache returns a copy with a cache policy, as the other stores have by default: a test of what
// another replica still sees after a change needs one.
func (f MemoryFactory) WithCache(p CachePolicy) MemoryFactory { f.cache = p; return f }

// Create implements [StoreFactory].
func (f MemoryFactory) Create(_ context.Context, _ string, b *fw.Boot) (Store, error) {
	if f.store == nil {
		return nil, fmt.Errorf("secrets.Memory needs a store: secrets.NewMemoryStore()")
	}
	if env := b.Environment(); env != "local" && env != "test" {
		return nil, fmt.Errorf("the memory secret store is for tests and local development: APP_ENV is '%s', not local or test", env)
	}
	if err := f.cache.Validate(); err != nil {
		return nil, err
	}
	return withCache(f.store, f.cache, b.Clock(), b.Logger(ModuleID)), nil
}
