package objectstore_test

import (
	"bytes"
	"context"
	"io"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/trace"
)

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

func TestStoreAndCapabilityOperationsEmitSpansAndMetricsWithoutKeys(t *testing.T) {
	t.Parallel()
	sink := &spanSink{}
	app := fw.New("os-trace",
		fw.WithEnvironment(map[string]string{
			"APP_ENV":              "test",
			"TRACING_SAMPLE_RATIO": "1",
			"OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "http://localhost:8080",
		}),
		fw.WithConfigDir(t.TempDir()),
		fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}),
		fw.WithTraceExporter(sink),
	)
	decl := objectstore.Declare(app)
	var store objectstore.Store
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		stores, err := objectstore.Build(ctx, b, decl, objectstore.WithStore("archive", objectstore.Memory()))
		if err != nil {
			return nil, err
		}
		store, _ = stores.Default()
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if store == nil {
		t.Fatal("store was not built")
		return
	}
	b := run.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "POST /files")
	if err := store.Put(ctx, "clients/hunter2/report.txt", []byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := store.Get(ctx, "clients/hunter2/report.txt"); err != nil || !ok {
		t.Fatalf("get: ok=%v err=%v", ok, err)
	}
	if _, err := objectstore.ReadURL(ctx, store, "clients/hunter2/report.txt", objectstore.ReadURLOptions{}); err != nil {
		t.Fatal(err)
	}
	stream, ok, err := objectstore.Open(ctx, store, "clients/hunter2/report.txt")
	if err != nil || !ok {
		t.Fatalf("open: ok=%v err=%v", ok, err)
	}
	_, _ = io.ReadAll(stream.Body)
	_ = stream.Body.Close()
	up, err := objectstore.StartUpload(ctx, store, "clients/hunter2/multi.bin", objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	part, err := objectstore.WritePart(ctx, store, up, 1, bytes.NewReader([]byte("part1")), 5)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := objectstore.CompleteUpload(ctx, store, up, []objectstore.Part{part}); err != nil {
		t.Fatal(err)
	}
	root.End()
	if err := run.Shutdown(); err != nil {
		t.Fatal(err)
	}

	sink.mu.Lock()
	defer sink.mu.Unlock()
	seen := map[string]bool{}
	for _, sp := range sink.spans {
		if sp.Kind == trace.Client {
			seen[sp.Name] = true
		}
		for _, a := range sp.Attrs {
			if strings.Contains(a.Str(), "hunter2") || strings.Contains(a.Str(), "sig=") {
				t.Errorf("span %s leaked key or signature in %s=%q", sp.Name, a.Key, a.Str())
			}
		}
	}
	for _, want := range []string{
		"objectstore put",
		"objectstore get",
		"objectstore presign_read",
		"objectstore open_stream",
		"objectstore start_upload",
		"objectstore write_part",
		"objectstore complete_upload",
	} {
		if !seen[want] {
			t.Errorf("missing span %q; saw %v", want, seen)
		}
	}

	var putCount uint64
	for _, fam := range b.Metrics().Snapshot().Families {
		if fam.Name == "fw_objectstore_operation_duration_seconds" {
			for _, s := range fam.Samples {
				if strings.Join(s.LabelValues, ",") == "archive,put" {
					putCount = s.Count
				}
			}
		}
	}
	if putCount != 1 {
		t.Errorf("fw_objectstore_operation_duration_seconds{archive,put} count = %d, want 1", putCount)
	}
}
