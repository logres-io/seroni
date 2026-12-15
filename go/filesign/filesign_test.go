package filesign_test

import (
	"archive/zip"
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/filesign"
)

func TestSignAndVerifySingleAndMultiFile_ClassicalAndHybrid(t *testing.T) {
	t.Parallel()
	edKey, err := filesign.GenerateEd25519Key("ed-1")
	if err != nil {
		t.Fatal(err)
	}
	rsaKey, err := filesign.GenerateRSAKey("rsa-1", 2048)
	if err != nil {
		t.Fatal(err)
	}
	pqKey, err := filesign.GenerateMLDSA65Key("pq-1")
	if err != nil {
		t.Fatal(err)
	}
	ks, err := filesign.KeySetFromSigners(edKey, rsaKey, pqKey)
	if err != nil {
		t.Fatal(err)
	}

	// PEM round-trip for all 3 key types.
	for _, k := range []*filesign.SigningKey{edKey, rsaKey, pqKey} {
		pemBytes, err := k.MarshalPrivateKeyPEM()
		if err != nil {
			t.Fatalf("marshal %s PEM: %v", k.Alg, err)
		}
		parsed, err := filesign.ParsePrivateKeyPEM(k.KID, pemBytes)
		if err != nil {
			t.Fatalf("parse %s PEM: %v", k.Alg, err)
		}
		if parsed.Alg != k.Alg {
			t.Fatalf("PEM alg mismatch: got %s want %s", parsed.Alg, k.Alg)
		}
	}

	// JWKS round-trip.
	jwksBytes, err := ks.MarshalJWKS()
	if err != nil {
		t.Fatal(err)
	}
	ksRoundTrip, err := filesign.ParseJWKS(jwksBytes)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	csvData := []byte("id,amount\ninv_1,100.00\ninv_2,250.50\n")

	// 1. Classical EdDSA default.
	_, envClassical, err := filesign.SignFile(
		[]*filesign.SigningKey{edKey},
		"invoices-2026-12.csv",
		"text/csv; charset=utf-8",
		bytes.NewReader(csvData),
		filesign.SignOptions{
			Issuer:   "https://billing.example.com",
			IssuedAt: now,
			ClientID: "clt_01JCLIENT",
			Purpose:  "export.invoices",
		},
	)
	if err != nil {
		t.Fatal(err)
	}

	vm, err := filesign.VerifyFile(t.Context(), ksRoundTrip, envClassical, "", bytes.NewReader(csvData), filesign.VerifyOptions{
		ExpectedIssuer:   "https://billing.example.com",
		ExpectedClientID: "clt_01JCLIENT",
		ExpectedPurpose:  "export.invoices",
	})
	if err != nil {
		t.Fatalf("classical verify failed: %v", err)
	}
	if vm.Hybrid {
		t.Fatal("classical-only manifest must not report Hybrid=true")
	}

	// Hybrid policy must refuse classical-only manifest.
	if _, err := filesign.VerifyFile(t.Context(), ksRoundTrip, envClassical, "", bytes.NewReader(csvData), filesign.VerifyOptions{
		Policy: filesign.PolicyHybrid,
	}); filesign.ReasonOf(err) != filesign.ReasonPolicyNotMet {
		t.Fatalf("expected policy_not_met, got %v", err)
	}

	// 2. Hybrid (EdDSA + ML-DSA-65) multi-file manifest.
	f1 := []byte("row1,100\n")
	f2 := []byte(`{"total":100}`)
	_, envHybrid, err := filesign.SignFiles(
		[]*filesign.SigningKey{edKey, pqKey},
		[]filesign.FileInput{
			{Path: "data/invoices.csv", ContentType: "text/csv", Reader: bytes.NewReader(f1)},
			{Path: "summary.json", ContentType: "application/json", Reader: bytes.NewReader(f2)},
		},
		filesign.SignOptions{
			Issuer:   "https://billing.example.com",
			IssuedAt: now,
			ClientID: "clt_01JCLIENT",
			Purpose:  "export.batch",
		},
	)
	if err != nil {
		t.Fatal(err)
	}

	filesMap := map[string][]byte{"data/invoices.csv": f1, "summary.json": f2}
	open := func(p string) (*bytes.Reader, error) { return bytes.NewReader(filesMap[p]), nil }
	_ = open

	vmHybrid, err := filesign.VerifyFiles(
		t.Context(),
		ksRoundTrip,
		envHybrid,
		func(p string) (io.ReadCloser, error) {
			b, ok := filesMap[p]
			if !ok {
				return nil, errNotFound
			}
			return io.NopCloser(bytes.NewReader(b)), nil
		},
		filesign.VerifyOptions{
			Policy:           filesign.PolicyHybrid,
			ExpectedClientID: "clt_01JCLIENT",
			ExpectedPurpose:  "export.batch",
		},
	)
	if err != nil {
		t.Fatalf("hybrid multi-file verify failed: %v", err)
	}
	if !vmHybrid.Hybrid || len(vmHybrid.Signatures) != 2 {
		t.Fatalf("expected Hybrid=true with 2 signatures, got %+v", vmHybrid)
	}

	// Classical-only verifier holding only edKey still verifies the hybrid manifest under default PolicyClassical!
	edOnlyKS, err := filesign.KeySetFromSigners(edKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := filesign.VerifyFile(t.Context(), edOnlyKS, envHybrid, "summary.json", bytes.NewReader(f2), filesign.VerifyOptions{
		Policy: filesign.PolicyClassical,
	}); err != nil {
		t.Fatalf("classical verifier should accept hybrid manifest when classical key is trusted: %v", err)
	}

	// Cross-tenant & cross-purpose replay refusal.
	if _, err := filesign.VerifyFile(t.Context(), ksRoundTrip, envHybrid, "summary.json", bytes.NewReader(f2), filesign.VerifyOptions{
		ExpectedClientID: "clt_OTHER",
	}); filesign.ReasonOf(err) != filesign.ReasonClientMismatch {
		t.Fatalf("expected client_mismatch, got %v", err)
	}
	if _, err := filesign.VerifyFile(t.Context(), ksRoundTrip, envHybrid, "summary.json", bytes.NewReader(f2), filesign.VerifyOptions{
		ExpectedPurpose: "export.payroll",
	}); filesign.ReasonOf(err) != filesign.ReasonPurposeMismatch {
		t.Fatalf("expected purpose_mismatch, got %v", err)
	}

	// Tampered payload refusal.
	if _, err := filesign.VerifyFile(t.Context(), ksRoundTrip, envHybrid, "summary.json", bytes.NewReader([]byte(`{"total":999}`)), filesign.VerifyOptions{
		Policy: filesign.PolicyHybrid,
	}); filesign.ReasonOf(err) != filesign.ReasonDigestMismatch {
		t.Fatalf("expected digest_mismatch, got %v", err)
	}
}

func TestSignedZip_MultiFileAndTamperDefense(t *testing.T) {
	t.Parallel()
	rsaKey, err := filesign.GenerateRSAKey("rsa-zip", 2048)
	if err != nil {
		t.Fatal(err)
	}
	pqKey, err := filesign.GenerateMLDSA65Key("pq-zip")
	if err != nil {
		t.Fatal(err)
	}
	ks, err := filesign.KeySetFromSigners(rsaKey, pqKey)
	if err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	_, _, err = filesign.WriteSignedZip(&buf, []*filesign.SigningKey{rsaKey, pqKey}, []filesign.FileInput{
		{Path: "ledger.csv", ContentType: "text/csv", Reader: strings.NewReader("acct,val\n1000,42\n")},
		{Path: "notes/readme.txt", ContentType: "text/plain", Reader: strings.NewReader("Signed export")},
	}, filesign.SignOptions{
		Issuer:   "https://erp.example.com",
		IssuedAt: time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC),
		ClientID: "clt_ACME",
		Purpose:  "export.ledger",
	})
	if err != nil {
		t.Fatal(err)
	}

	vm, err := filesign.VerifySignedZipBytes(t.Context(), buf.Bytes(), ks, filesign.VerifyOptions{
		Policy:           filesign.PolicyHybrid,
		ExpectedClientID: "clt_ACME",
		ExpectedPurpose:  "export.ledger",
	})
	if err != nil {
		t.Fatalf("VerifySignedZipBytes: %v", err)
	}
	if !vm.Hybrid || len(vm.Payload.Files) != 2 {
		t.Fatalf("unexpected verified zip result: %+v", vm)
	}

	// Smuggle an unsigned extra file into the ZIP -> must be refused as unexpected_file.
	smuggled := cloneZipWithExtra(t, buf.Bytes(), "evil.txt", []byte("unsigned payload"))
	if _, err := filesign.VerifySignedZipBytes(t.Context(), smuggled, ks, filesign.VerifyOptions{}); filesign.ReasonOf(err) != filesign.ReasonUnexpectedFile {
		t.Fatalf("expected unexpected_file for smuggled entry, got %v", err)
	}

	// Tamper with one file inside the ZIP -> digest_mismatch.
	tampered := cloneZipReplacing(t, buf.Bytes(), "ledger.csv", []byte("acct,val\n1000,99\n"))
	if _, err := filesign.VerifySignedZipBytes(t.Context(), tampered, ks, filesign.VerifyOptions{}); filesign.ReasonOf(err) != filesign.ReasonDigestMismatch {
		t.Fatalf("expected digest_mismatch for tampered zip entry, got %v", err)
	}

	// Zip-slip path -> invalid_path.
	zipSlip := cloneZipWithExtra(t, buf.Bytes(), "../escape.txt", []byte("x"))
	if _, err := filesign.VerifySignedZipBytes(t.Context(), zipSlip, ks, filesign.VerifyOptions{}); filesign.ReasonOf(err) != filesign.ReasonInvalidPath {
		t.Fatalf("expected invalid_path for zip-slip entry, got %v", err)
	}
}

func TestHTTPHeadersAndJWKSFetcher(t *testing.T) {
	t.Parallel()
	edKey, err := filesign.GenerateEd25519Key("http-ed-1")
	if err != nil {
		t.Fatal(err)
	}
	ks, err := filesign.KeySetFromSigners(edKey)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(filesign.ServeKeysHandler(ks))
	defer srv.Close()

	payload := []byte("hello signed http download")
	fd, err := filesign.DigestReader("report.txt", "text/plain", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	_, envBytes, err := filesign.SignDigests([]*filesign.SigningKey{edKey}, []filesign.FileDigest{fd}, filesign.SignOptions{
		Issuer:  srv.URL,
		Purpose: "download.report",
	})
	if err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	if err := filesign.SetDownloadHeaders(rec.Header(), fd, envBytes); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(rec.Header().Get(filesign.HeaderContentDigest), "sha-256=:") {
		t.Fatalf("unexpected Content-Digest: %q", rec.Header().Get(filesign.HeaderContentDigest))
	}
	parsedEnv, err := filesign.ParseManifestHeader(rec.Header().Get(filesign.HeaderSignatureManifest))
	if err != nil {
		t.Fatal(err)
	}

	fetcher := filesign.NewJWKSFetcher(srv.URL, srv.Client())
	if _, err := filesign.VerifyFile(t.Context(), fetcher, parsedEnv, "", bytes.NewReader(payload), filesign.VerifyOptions{
		ExpectedIssuer:  srv.URL,
		ExpectedPurpose: "download.report",
	}); err != nil {
		t.Fatalf("verify via JWKSFetcher: %v", err)
	}
}

var errNotFound = http.ErrMissingFile

func cloneZipWithExtra(t *testing.T, orig []byte, extraName string, extraBody []byte) []byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(orig), int64(len(orig)))
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	zw := zip.NewWriter(&out)
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		var b bytes.Buffer
		_, _ = b.ReadFrom(rc)
		_ = rc.Close()
		w, err := zw.Create(f.Name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write(b.Bytes())
	}
	w, err := zw.Create(extraName)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write(extraBody)
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func cloneZipReplacing(t *testing.T, orig []byte, target string, replacement []byte) []byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(orig), int64(len(orig)))
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	zw := zip.NewWriter(&out)
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		var b bytes.Buffer
		_, _ = b.ReadFrom(rc)
		_ = rc.Close()
		w, err := zw.Create(f.Name)
		if err != nil {
			t.Fatal(err)
		}
		if f.Name == target {
			_, _ = w.Write(replacement)
		} else {
			_, _ = w.Write(b.Bytes())
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}
