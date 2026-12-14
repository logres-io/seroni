package trace

import (
	"encoding/binary"
	"encoding/hex"
	"math/rand/v2"
	"sync"
)

// ID names one trace: 16 bytes, never all zero.
type ID [16]byte

// SpanID names one span: 8 bytes, never all zero.
type SpanID [8]byte

// IsZero reports whether the id is the invalid all-zero id.
func (t ID) IsZero() bool { return t == ID{} }

// String returns the id as 32 lower-case hexadecimal characters.
func (t ID) String() string { return hex.EncodeToString(t[:]) }

// IsZero reports whether the id is the invalid all-zero id.
func (s SpanID) IsZero() bool { return s == SpanID{} }

// String returns the id as 16 lower-case hexadecimal characters.
func (s SpanID) String() string { return hex.EncodeToString(s[:]) }

// IDs makes trace and span ids. Safe for concurrent use.
// Unseeded generators use Go's lock-free per-P runtime random source; seeded generators use a
// deterministic ChaCha8 stream for tests.
type IDs struct {
	mu sync.Mutex
	r  *rand.ChaCha8 // nil when unseeded (lock-free fast path)
}

// NewIDs returns a generator backed by the runtime's lock-free random source.
func NewIDs() *IDs { return &IDs{} }

// NewSeededIDs returns a generator that makes the same ids for the same seed (tests).
func NewSeededIDs(seed [32]byte) *IDs { return &IDs{r: rand.NewChaCha8(seed)} }

// TraceID returns a new trace id.
func (g *IDs) TraceID() ID {
	var id ID
	if g.r == nil {
		for id.IsZero() {
			binary.LittleEndian.PutUint64(id[0:8], rand.Uint64())  //nolint:gosec // trace IDs are non-cryptographic correlation identifiers
			binary.LittleEndian.PutUint64(id[8:16], rand.Uint64()) //nolint:gosec // trace IDs are non-cryptographic correlation identifiers
		}
		return id
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for id.IsZero() {
		_, _ = g.r.Read(id[:]) // ChaCha8.Read never fails
	}
	return id
}

// SpanID returns a new span id.
func (g *IDs) SpanID() SpanID {
	var id SpanID
	if g.r == nil {
		for id.IsZero() {
			binary.LittleEndian.PutUint64(id[0:8], rand.Uint64()) //nolint:gosec // span IDs are non-cryptographic correlation identifiers
		}
		return id
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for id.IsZero() {
		_, _ = g.r.Read(id[:]) // ChaCha8.Read never fails
	}
	return id
}
