package redisfw

import (
	"context"
	"errors"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
)

// redisHook records a CLIENT span and metrics for every Redis command and pipeline without ever
// putting keys, values or server error text onto spans.
type redisHook struct {
	instance  string
	host      string
	port      int64
	namespace string
	clock     fw.Clock

	durations *metrics.Timer   // {instance, command}
	failures  *metrics.Counter // {instance, command}
}

type redisMetrics struct {
	durations *metrics.Timer
	failures  *metrics.Counter
}

func newRedisMetrics(b *fw.Boot) (*redisMetrics, error) {
	m := b.Metrics()
	durations, err := m.Timer("fw_redis_command_duration_seconds",
		"Time a Redis command or pipeline took, by instance and command.", "instance", "command")
	if err != nil {
		return nil, err
	}
	failures, err := m.Counter("fw_redis_command_errors_total",
		"Redis commands or pipelines that failed (excluding cache misses and cancellation).", "instance", "command")
	if err != nil {
		return nil, err
	}
	return &redisMetrics{durations: durations, failures: failures}, nil
}

func newHook(instance string, opts *redis.Options, clock fw.Clock, m *redisMetrics) *redisHook {
	host, portStr, err := net.SplitHostPort(opts.Addr)
	if err != nil {
		host = opts.Addr
	}
	port, _ := strconv.ParseInt(portStr, 10, 64)
	h := &redisHook{
		instance:  instance,
		host:      host,
		port:      port,
		namespace: strconv.Itoa(opts.DB),
		clock:     clock,
	}
	if m != nil {
		h.durations, h.failures = m.durations, m.failures
	}
	return h
}

func (h *redisHook) DialHook(next redis.DialHook) redis.DialHook { return next }

func (h *redisHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		op := commandName(cmd)
		ctx, span := h.startSpan(ctx, op)
		var start time.Time
		if h.clock != nil && h.durations != nil {
			start = h.clock.Now()
		}
		err := next(ctx, cmd)
		h.finish(span, op, start, err)
		return err
	}
}

func (h *redisHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		const op = "PIPELINE"
		ctx, span := h.startSpan(ctx, op, trace.Int("db.operation.batch.size", int64(len(cmds))))
		var start time.Time
		if h.clock != nil && h.durations != nil {
			start = h.clock.Now()
		}
		err := next(ctx, cmds)
		h.finish(span, op, start, err)
		return err
	}
}

func (h *redisHook) startSpan(ctx context.Context, op string, extra ...trace.Attr) (context.Context, *trace.Span) {
	attrs := make([]trace.Attr, 0, 6+len(extra))
	attrs = append(attrs,
		trace.String("db.system.name", "redis"),
		trace.String("db.operation.name", op),
		trace.String("fw.redis.instance", h.instance),
		trace.String("server.address", h.host),
		trace.String("db.namespace", h.namespace),
	)
	if h.port > 0 {
		attrs = append(attrs, trace.Int("server.port", h.port))
	}
	attrs = append(attrs, extra...)
	return trace.StartKind(ctx, trace.Client, "redis "+op, attrs...)
}

func (h *redisHook) finish(span *trace.Span, op string, start time.Time, err error) {
	if h.clock != nil && h.durations != nil {
		h.durations.With(h.instance, op).Record(h.clock.Now().Sub(start))
	}
	if isRedisFailure(err) {
		if h.failures != nil {
			h.failures.With(h.instance, op).Inc()
		}
		span.FailWith("redis "+op+" failed", err)
	}
	span.End()
}

func isRedisFailure(err error) bool {
	return err != nil && !errors.Is(err, redis.Nil) && !errors.Is(err, context.Canceled)
}

func commandName(cmd redis.Cmder) string {
	if cmd == nil || cmd.Name() == "" {
		return "UNKNOWN"
	}
	return strings.ToUpper(cmd.Name())
}
