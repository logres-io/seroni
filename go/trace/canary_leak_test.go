package trace_test

import (
	"encoding/json"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/trace"
)

type canaryFile struct {
	Canaries map[string]string `json:"canaries"`
}

func loadCanaries(t *testing.T) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "conformance", "trace", "canaries.json"))
	if err != nil {
		t.Fatalf("read canaries.json: %v", err)
	}
	var cf canaryFile
	if err := json.Unmarshal(raw, &cf); err != nil {
		t.Fatalf("parse canaries.json: %v", err)
	}
	return cf.Canaries
}

func TestPlantedCanariesNeverReachExportedSpansOrOTLP(t *testing.T) {
	canaries := loadCanaries(t)

	var kept []trace.SpanData
	now := time.Date(2026, 12, 12, 7, 0, 0, 0, time.UTC)
	tracer, err := trace.New(trace.Options{
		Now:   func() time.Time { return now },
		IDs:   trace.NewIDs(),
		Ratio: 1,
		Sink:  func(s []trace.SpanData) { kept = append(kept, s...) },
	})
	if err != nil {
		t.Fatal(err)
	}

	ctx, root := tracer.Root(t.Context(), trace.Server, "GET /customers/{id}")

	// Secret & ProtectedValue formatting paths.
	sec := config.NewSecret(canaries["secretToken"])
	pii := protect.NewValue(canaries["identityNumber"])
	_, fmtSpan := trace.Start(ctx, "format-check",
		trace.String("secret", sec.String()),
		trace.String("pii", pii.String()),
	)
	fmtSpan.End()

	// Data-leaking error types scrubbed automatically by Span.Fail.
	_, urlSpan := trace.StartKind(ctx, trace.Client, "GET external")
	urlSpan.Fail(&url.Error{
		Op:  "Get",
		URL: "https://api.example.test/v1?api_key=" + canaries["queryParamSecret"],
		Err: os.ErrDeadlineExceeded,
	})
	urlSpan.End()

	_, dnsSpan := trace.StartKind(ctx, trace.Client, "DNS lookup")
	dnsSpan.Fail(&net.DNSError{Name: canaries["dnsHostSecret"], Err: "no such host"})
	dnsSpan.End()

	_, pathSpan := trace.Start(ctx, "read-file")
	pathSpan.Fail(&os.PathError{Op: "open", Path: canaries["filePathSecret"], Err: os.ErrNotExist})
	pathSpan.End()

	_, jsonSpan := trace.Start(ctx, "decode-json")
	var dummy map[string]any
	jsonErr := json.Unmarshal([]byte(`{"x": `+canaries["jsonBodyFragment"]+`}`), &dummy)
	jsonSpan.Fail(jsonErr)
	jsonSpan.End()

	root.End()

	if len(kept) == 0 {
		t.Fatal("expected exported spans")
	}
	otlp := string(trace.EncodeOTLP([]trace.Attr{trace.String("service.name", "canary-test")}, kept))
	for name, canary := range canaries {
		if strings.Contains(otlp, canary) {
			t.Errorf("canary %q (%s) leaked into exported OTLP payload:\n%s", name, canary, otlp)
		}
	}
}
