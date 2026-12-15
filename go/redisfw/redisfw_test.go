package redisfw

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/trace"
)

func TestMain(m *testing.M) { fwtest.Main(m) }

func TestURLRules(t *testing.T) {
	t.Parallel()
	o, err := options("x", "redis://user:pw@cache.example.com/3")
	if err != nil || o.Addr != "cache.example.com:6379" || o.Username != "user" || o.Password != "pw" || o.DB != 3 {
		t.Errorf("options %+v %v", o, err)
	}
	o, err = options("x", "redis://onlysecret@h:6380")
	if err != nil || o.Password != "onlysecret" || o.Username != "" || o.Addr != "h:6380" {
		t.Errorf("user info without ':' must be the password: %+v %v", o, err)
	}
	if o, err := options("x", "rediss://h"); err != nil || o.TLSConfig == nil {
		t.Errorf("rediss: %+v %v", o, err)
	}
	for raw, want := range map[string]string{
		"http://h":     "must start with redis://",
		"redis:///0":   "has no host",
		"redis://h/db": "the url path must be a database number",
	} {
		if _, err := options("x", raw); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: err %v, want %q", raw, err, want)
		}
	}
}

func TestConnectThroughAnApplication(t *testing.T) {
	t.Parallel()
	r := fwtest.NewRedis(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("redis:\n  instances:\n    default: { url: placeholder, timeout: 2s }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	app := fw.New("r", fw.WithEnvironment(map[string]string{"REDIS_INSTANCES_DEFAULT_URL": r.URL}),
		fw.WithConfigDir(dir), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	d := Declare(app)
	var c *Client
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		clients, err := Connect(ctx, b, d)
		if err != nil {
			return nil, err
		}
		def, ok := clients.Default()
		if !ok {
			return nil, context.Canceled
		}
		c = def
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if c == nil {
		t.Fatal("build did not run")
	}
	if res, ok := run.Health(t.Context()).Result("redis:default"); !ok || res.Status != fw.Up {
		t.Errorf("health %+v", res)
	}
	_ = run.Shutdown()
	if err := c.Ping(context.Background()); err == nil {
		t.Error("the client is still open after shutdown")
	}
}

func TestRangesAreStartupProblems(t *testing.T) {
	t.Parallel()
	for env, want := range map[string]string{
		"5000": "must be 1 to 1000, was 5000",
		"0":    "must be 1 to 1000, was 0",
	} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("redis:\n  instances:\n    default: { url: redis://h }\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		app := fw.New("r", fw.WithEnvironment(map[string]string{"REDIS_INSTANCES_DEFAULT_POOL_MAX": env}),
			fw.WithConfigDir(dir), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
		Declare(app)
		_, err := app.Start(t.Context(), func(context.Context, *fw.Boot) (fw.Serve, error) { return nil, nil })
		if err == nil || !strings.Contains(err.Error(), "key 'redis.instances.default.pool.max'") || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", env, err)
		}
	}
	for env, want := range map[string]string{"6m": "must be 1ns to 5m0s, was 6m0s", "0s": "must be 1ns to 5m0s, was 0s"} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("redis:\n  instances:\n    default: { url: redis://h }\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		app := fw.New("r", fw.WithEnvironment(map[string]string{"REDIS_INSTANCES_DEFAULT_TIMEOUT": env}),
			fw.WithConfigDir(dir), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
		Declare(app)
		_, err := app.Start(t.Context(), func(context.Context, *fw.Boot) (fw.Serve, error) { return nil, nil })
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", env, err)
		}
	}
}

type spanSink struct {
	mu    sync.Mutex
	spans []trace.SpanData
}

func (s *spanSink) Export(_ context.Context, spans []trace.SpanData) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.spans = append(s.spans, spans...)
	return nil
}

func (*spanSink) Shutdown(context.Context) error { return nil }

func TestCommandsEmitClientSpansAndMetricsWithoutLeakingKeys(t *testing.T) {
	t.Parallel()
	r := fwtest.NewRedis(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("redis:\n  instances:\n    default: { url: placeholder, timeout: 2s }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sink := &spanSink{}
	app := fw.New("r",
		fw.WithEnvironment(map[string]string{
			"APP_ENV":                     "test",
			"REDIS_INSTANCES_DEFAULT_URL": r.URL,
			"TRACING_SAMPLE_RATIO":        "1",
		}),
		fw.WithConfigDir(dir),
		fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}),
		fw.WithTraceExporter(sink),
	)
	d := Declare(app)
	var c *Client
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		clients, err := Connect(ctx, b, d)
		if err != nil {
			return nil, err
		}
		def, ok := clients.Default()
		if !ok {
			return nil, context.Canceled
		}
		c = def
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if c == nil {
		t.Fatal("client was not built")
		return
	}
	b := run.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /cache")
	if err := c.Redis().Set(ctx, "secret-key-hunter2", "secret-val", 0).Err(); err != nil {
		t.Fatal(err)
	}
	// Cache miss (redis.Nil) is an outcome, not an error.
	_ = c.Redis().Get(ctx, "missing-key-hunter2").Err()
	root.End()
	if err := run.Shutdown(); err != nil {
		t.Fatal(err)
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	var sawSet, sawGet bool
	for _, sp := range sink.spans {
		for _, a := range sp.Attrs {
			if strings.Contains(a.Str(), "hunter2") {
				t.Errorf("span %s leaked key/value in %s=%q", sp.Name, a.Key, a.Str())
			}
		}
		switch sp.Name {
		case "redis SET":
			sawSet = true
			if sp.Kind != trace.Client || sp.Status != trace.Unset {
				t.Errorf("SET span = %+v", sp)
			}
			attrs := map[string]trace.Attr{}
			for _, a := range sp.Attrs {
				attrs[a.Key] = a
			}
			if attrs["db.system.name"].Str() != "redis" || attrs["db.operation.name"].Str() != "SET" ||
				attrs["fw.redis.instance"].Str() != "default" || attrs["server.address"].Str() == "" ||
				attrs["server.port"].Int64() <= 0 || attrs["db.namespace"].Str() != "0" {
				t.Errorf("SET span attrs = %+v", sp.Attrs)
			}
		case "redis GET":
			sawGet = true
			if sp.Status != trace.Unset {
				t.Errorf("cache miss GET should not fail span: %+v", sp)
			}
		}
	}
	if !sawSet || !sawGet {
		t.Errorf("expected redis SET and GET spans, got %+v", sink.spans)
	}
	var setCount uint64
	for _, fam := range b.Metrics().Snapshot().Families {
		if fam.Name == "fw_redis_command_duration_seconds" {
			for _, s := range fam.Samples {
				if strings.Join(s.LabelValues, ",") == "default,SET" {
					setCount = s.Count
				}
			}
		}
	}
	if setCount != 1 {
		t.Errorf("fw_redis_command_duration_seconds{default,SET} count = %d, want 1", setCount)
	}
}
