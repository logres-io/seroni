package objectstore

import (
	"context"
	"errors"
	"io"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
)

// storeMetrics records operation timings and failures across an application's object stores.
type storeMetrics struct {
	clock     fw.Clock
	durations *metrics.Timer   // {store, operation}
	failures  *metrics.Counter // {store, operation}
}

func newStoreMetrics(b *fw.Boot) (*storeMetrics, error) {
	m := b.Metrics()
	durations, err := m.Timer("fw_objectstore_operation_duration_seconds",
		"Time an object store operation took, by store and operation.", "store", "operation")
	if err != nil {
		return nil, err
	}
	failures, err := m.Counter("fw_objectstore_operation_errors_total",
		"Object store operations that failed unexpectedly (excluding invalid arguments, unsupported capabilities, missing uploads and cancellation).",
		"store", "operation")
	if err != nil {
		return nil, err
	}
	return &storeMetrics{clock: b.Clock(), durations: durations, failures: failures}, nil
}

// observeOp starts a CLIENT span for an object store operation, records metrics when m is non-nil,
// and marks the span failed only on unexpected store failures. Never records keys, signed URLs or
// upload IDs on the span.
func observeOp(ctx context.Context, storeName, op string, m *storeMetrics, fn func(context.Context) error) error {
	ctx, span := trace.StartKind(ctx, trace.Client, "objectstore "+op,
		trace.String("fw.objectstore.store", storeName),
		trace.String("fw.objectstore.operation", op),
	)
	var start time.Time
	if m != nil && m.clock != nil {
		start = m.clock.Now()
	}
	err := fn(ctx)
	if m != nil && m.clock != nil && m.durations != nil {
		m.durations.With(storeName, op).Record(m.clock.Now().Sub(start))
	}
	if isStoreFailure(err) {
		if m != nil && m.failures != nil {
			m.failures.With(storeName, op).Inc()
		}
		span.FailWith("objectstore "+op+" failed", err)
	}
	span.End()
	return err
}

func isStoreFailure(err error) bool {
	return err != nil &&
		!errors.Is(err, context.Canceled) &&
		!errors.Is(err, ErrInvalidArgument) &&
		!errors.Is(err, ErrUnsupported) &&
		!errors.Is(err, ErrUploadNotFound)
}

// tracedStore wraps a driver Store built by [Build] so that whole-value operations emit spans and
// metrics while preserving exact optional capabilities via [unwrapStore].
type tracedStore struct {
	inner Store
	obs   *storeMetrics
}

// fullTracedStore wraps a driver that implements all four optional capabilities (every built-in
// driver: memory, folder and s3store) so callers type-asserting Presigner, Streamer, Lister or
// Multiparter directly on a Store from Build still succeed.
type fullTracedStore struct {
	*tracedStore
	Presigner
	Streamer
	Lister
	Multiparter
}

func wrapStore(inner Store, obs *storeMetrics) Store {
	base := &tracedStore{inner: inner, obs: obs}
	p, okP := inner.(Presigner)
	st, okS := inner.(Streamer)
	l, okL := inner.(Lister)
	m, okM := inner.(Multiparter)
	if okP && okS && okL && okM {
		return &fullTracedStore{tracedStore: base, Presigner: p, Streamer: st, Lister: l, Multiparter: m}
	}
	return base
}

func unwrapStore(s Store) (Store, *storeMetrics) {
	switch ts := s.(type) {
	case *tracedStore:
		if ts != nil {
			return ts.inner, ts.obs
		}
	case *fullTracedStore:
		if ts != nil && ts.tracedStore != nil {
			return ts.inner, ts.obs
		}
	}
	return s, nil
}

func (s *tracedStore) Name() string { return s.inner.Name() }

func (s *tracedStore) Put(ctx context.Context, key string, content []byte) error {
	return observeOp(ctx, s.inner.Name(), "put", s.obs, func(ctx context.Context) error {
		return s.inner.Put(ctx, key, content)
	})
}

func (s *tracedStore) Get(ctx context.Context, key string) ([]byte, bool, error) {
	var (
		data []byte
		ok   bool
	)
	err := observeOp(ctx, s.inner.Name(), "get", s.obs, func(ctx context.Context) error {
		var err error
		data, ok, err = s.inner.Get(ctx, key)
		return err
	})
	return data, ok, err
}

func (s *tracedStore) Delete(ctx context.Context, key string) error {
	return observeOp(ctx, s.inner.Name(), "delete", s.obs, func(ctx context.Context) error {
		return s.inner.Delete(ctx, key)
	})
}

func (s *tracedStore) PutObject(ctx context.Context, key string, o Object) error {
	return observeOp(ctx, s.inner.Name(), "put", s.obs, func(ctx context.Context) error {
		return s.inner.PutObject(ctx, key, o)
	})
}

func (s *tracedStore) GetObject(ctx context.Context, key string) (Object, bool, error) {
	var (
		obj Object
		ok  bool
	)
	err := observeOp(ctx, s.inner.Name(), "get", s.obs, func(ctx context.Context) error {
		var err error
		obj, ok, err = s.inner.GetObject(ctx, key)
		return err
	})
	return obj, ok, err
}

func (s *tracedStore) Close() error {
	if c, ok := s.inner.(io.Closer); ok {
		return c.Close()
	}
	return nil
}
