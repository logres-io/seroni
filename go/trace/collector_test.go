package trace_test

import (
	"errors"
	"os"
	"testing"
	"time"

	"seroni.logres.io/go/trace"
)

// TestExportToARealCollector sends one small trace to the OTLP endpoint named by
// FW_TEST_OTLP_ENDPOINT (for example http://127.0.0.1:4318, a local Jaeger) and prints its trace
// id, so that it can be looked up there. It is skipped without the variable: no other test needs
// a collector.
func TestExportToARealCollector(t *testing.T) {
	endpoint := os.Getenv("FW_TEST_OTLP_ENDPOINT")
	if endpoint == "" {
		t.Skip("FW_TEST_OTLP_ENDPOINT is not set")
	}
	exporter, err := trace.NewOTLP(trace.OTLPOptions{
		Endpoint: endpoint,
		Resource: []trace.Attr{trace.String("service.name", "fw-collector-check"), trace.String("service.version", "test")},
	})
	if err != nil {
		t.Fatal(err)
	}
	var kept []trace.SpanData
	tracer, err := trace.New(trace.Options{
		Now: time.Now, IDs: trace.NewIDs(), Ratio: 1, //nolint:forbidigo // a real collector wants real times
		Sink: func(s []trace.SpanData) { kept = append(kept, s...) },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, root := tracer.Root(t.Context(), trace.Server, "GET /orders/{id}",
		trace.WithAttrs(trace.String("http.request.method", "GET"), trace.Int("http.response.status_code", 200)))
	ctx, useCase := trace.Start(ctx, "usecase place-order", trace.String("fw.usecase.outcome", "committed"))
	_, statement := trace.StartKind(ctx, trace.Client, "db InsertOrder", trace.String("db.query.text", "INSERT INTO orders (id) VALUES ($1)"))
	statement.Event("retry", trace.Int("attempt", 2))
	statement.End()
	_, failed := trace.StartKind(ctx, trace.Client, "POST rates", trace.Bool("fw.test", true), trace.Float("fw.ratio", 0.5))
	failed.Fail(errors.New("could not connect"))
	failed.End()
	useCase.End()
	id := root.Context().TraceID
	root.End()
	if len(kept) != 4 {
		t.Fatalf("%d spans kept", len(kept))
	}
	if err := exporter.Export(t.Context(), kept); err != nil {
		t.Fatalf("the collector refused the export: %v", err)
	}
	t.Logf("exported trace %s", id)
}
