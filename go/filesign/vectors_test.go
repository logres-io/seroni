package filesign_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/filesign"
	"seroni.logres.io/go/internal/conformance"
)

type fcsigVector struct {
	Description string          `json:"description"`
	Issuer      string          `json:"issuer"`
	JWKS        json.RawMessage `json:"jwks"`
	Cases       []fcsigCase     `json:"cases"`
}

type fcsigCase struct {
	Name             string            `json:"name"`
	Policy           string            `json:"policy"`
	ExpectedIssuer   string            `json:"expectedIssuer,omitempty"`
	ExpectedClientID string            `json:"expectedClientId,omitempty"`
	ExpectedPurpose  string            `json:"expectedPurpose,omitempty"`
	Envelope         json.RawMessage   `json:"envelope"`
	Files            map[string]string `json:"files"` // path -> base64(content)
	Expect           string            `json:"expect"`
	ExpectHybrid     bool              `json:"expectHybrid,omitempty"`
}

type zipVector struct {
	Description string          `json:"description"`
	JWKS        json.RawMessage `json:"jwks"`
	Cases       []zipCase       `json:"cases"`
}

type zipCase struct {
	Name             string `json:"name"`
	Policy           string `json:"policy"`
	ExpectedClientID string `json:"expectedClientId,omitempty"`
	ExpectedPurpose  string `json:"expectedPurpose,omitempty"`
	ZipBase64        string `json:"zipBase64"`
	Expect           string `json:"expect"`
	ExpectHybrid     bool   `json:"expectHybrid,omitempty"`
}

func TestConformanceVectors_FcSigV1(t *testing.T) {
	t.Parallel()
	raw := conformance.ReadFile(t, "filesign/fcsig-v1.json")
	var v fcsigVector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	ks, err := filesign.ParseJWKS(v.JWKS)
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) < 10 {
		t.Fatalf("expected at least 10 cases, got %d", len(v.Cases))
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			decoded := make(map[string][]byte, len(c.Files))
			for p, b64 := range c.Files {
				b, err := base64.StdEncoding.DecodeString(b64)
				if err != nil {
					t.Fatal(err)
				}
				decoded[p] = b
			}
			vm, err := filesign.VerifyFiles(
				t.Context(),
				ks,
				c.Envelope,
				func(p string) (io.ReadCloser, error) {
					b, ok := decoded[p]
					if !ok {
						return nil, errNotFound
					}
					return io.NopCloser(bytes.NewReader(b)), nil
				},
				filesign.VerifyOptions{
					Policy:           filesign.Policy(c.Policy),
					ExpectedIssuer:   c.ExpectedIssuer,
					ExpectedClientID: c.ExpectedClientID,
					ExpectedPurpose:  c.ExpectedPurpose,
				},
			)
			got := "valid"
			if err != nil {
				got = filesign.ReasonOf(err)
				if got == "" {
					t.Fatalf("non-VerificationError: %v", err)
				}
			}
			if got != c.Expect {
				t.Fatalf("got %q (%v), want %q", got, err, c.Expect)
			}
			if got == "valid" && vm.Hybrid != c.ExpectHybrid {
				t.Fatalf("Hybrid=%v, want %v", vm.Hybrid, c.ExpectHybrid)
			}
		})
	}
}

func TestConformanceVectors_ZipV1(t *testing.T) {
	t.Parallel()
	raw := conformance.ReadFile(t, "filesign/zip-v1.json")
	var v zipVector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	ks, err := filesign.ParseJWKS(v.JWKS)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			zb, err := base64.StdEncoding.DecodeString(c.ZipBase64)
			if err != nil {
				t.Fatal(err)
			}
			vm, err := filesign.VerifySignedZipBytes(t.Context(), zb, ks, filesign.VerifyOptions{
				Policy:           filesign.Policy(c.Policy),
				ExpectedClientID: c.ExpectedClientID,
				ExpectedPurpose:  c.ExpectedPurpose,
			})
			got := "valid"
			if err != nil {
				got = filesign.ReasonOf(err)
			}
			if got != c.Expect {
				t.Fatalf("got %q (%v), want %q", got, err, c.Expect)
			}
			if got == "valid" && vm.Hybrid != c.ExpectHybrid {
				t.Fatalf("Hybrid=%v, want %v", vm.Hybrid, c.ExpectHybrid)
			}
		})
	}
}

func TestConformanceVectors_WriteFcSigAndZip(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/filesign/{fcsig-v1,zip-v1}.json")
	}
	const issuer = "https://exports.example.test"
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)

	edKey, err := filesign.GenerateEd25519Key("fs-ed-1")
	if err != nil {
		t.Fatal(err)
	}
	rsaKey, err := filesign.GenerateRSAKey("fs-rsa-1", 2048)
	if err != nil {
		t.Fatal(err)
	}
	pqKey, err := filesign.GenerateMLDSA65Key("fs-pq-1")
	if err != nil {
		t.Fatal(err)
	}
	ks, err := filesign.KeySetFromSigners(edKey, rsaKey, pqKey)
	if err != nil {
		t.Fatal(err)
	}
	jwksBytes, err := ks.MarshalJWKS()
	if err != nil {
		t.Fatal(err)
	}

	csvBytes := []byte("id,amount\ninv_1,100.00\ninv_2,250.50\n")
	jsonBytes := []byte(`{"count":2,"currency":"EUR"}`)
	csvB64 := base64.StdEncoding.EncodeToString(csvBytes)
	jsonB64 := base64.StdEncoding.EncodeToString(jsonBytes)

	opts := filesign.SignOptions{
		Issuer:   issuer,
		IssuedAt: now,
		ClientID: "clt_01JTESTCLIENT",
		Purpose:  "export.invoices",
	}

	_, envEd, err := filesign.SignFile([]*filesign.SigningKey{edKey}, "invoices.csv", "text/csv", bytes.NewReader(csvBytes), opts)
	if err != nil {
		t.Fatal(err)
	}
	_, envRSA, err := filesign.SignFile([]*filesign.SigningKey{rsaKey}, "invoices.csv", "text/csv", bytes.NewReader(csvBytes), opts)
	if err != nil {
		t.Fatal(err)
	}
	_, envHybridEd, err := filesign.SignFiles(
		[]*filesign.SigningKey{edKey, pqKey},
		[]filesign.FileInput{
			{Path: "invoices.csv", ContentType: "text/csv", Reader: bytes.NewReader(csvBytes)},
			{Path: "meta/summary.json", ContentType: "application/json", Reader: bytes.NewReader(jsonBytes)},
		},
		opts,
	)
	if err != nil {
		t.Fatal(err)
	}
	_, envHybridRSA, err := filesign.SignFile([]*filesign.SigningKey{rsaKey, pqKey}, "invoices.csv", "text/csv", bytes.NewReader(csvBytes), opts)
	if err != nil {
		t.Fatal(err)
	}
	_, envPQOnly, err := filesign.SignFile([]*filesign.SigningKey{pqKey}, "invoices.csv", "text/csv", bytes.NewReader(csvBytes), opts)
	if err != nil {
		t.Fatal(err)
	}

	// Mutate envelopes for negative cases.
	mutateEnv := func(src []byte, fn func(*filesign.Envelope)) []byte {
		var e filesign.Envelope
		if err := json.Unmarshal(src, &e); err != nil {
			t.Fatal(err)
		}
		fn(&e)
		b, err := json.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}

	envAlgMismatch := mutateEnv(envHybridEd, func(e *filesign.Envelope) {
		e.Signatures[0].KID = "fs-pq-1" // EdDSA claiming PQ key
	})
	envShortPQ := mutateEnv(envPQOnly, func(e *filesign.Envelope) {
		rawSig, _ := base64.RawURLEncoding.DecodeString(e.Signatures[0].Sig)
		e.Signatures[0].Sig = base64.RawURLEncoding.EncodeToString(rawSig[:len(rawSig)-1])
	})
	envTamperedSig := mutateEnv(envEd, func(e *filesign.Envelope) {
		rawSig, _ := base64.RawURLEncoding.DecodeString(e.Signatures[0].Sig)
		rawSig[0] ^= 0xff
		e.Signatures[0].Sig = base64.RawURLEncoding.EncodeToString(rawSig)
	})
	envBadAlg := mutateEnv(envEd, func(e *filesign.Envelope) {
		e.Signatures[0].Alg = "HS256"
	})

	fv := fcsigVector{
		Description: "Shared conformance vectors for fc-file-sig/v1 (single-file, multi-file, EdDSA, RS256, ML-DSA-65 hybrid, policy enforcement, tamper and replay refusal). Public keys only.",
		Issuer:      issuer,
		JWKS:        jwksBytes,
		Cases: []fcsigCase{
			{Name: "valid_eddsa_classical", Policy: "classical", ExpectedIssuer: issuer, ExpectedClientID: "clt_01JTESTCLIENT", ExpectedPurpose: "export.invoices", Envelope: envEd, Files: map[string]string{"invoices.csv": csvB64}, Expect: "valid"},
			{Name: "valid_rs256_classical", Policy: "classical", ExpectedIssuer: issuer, ExpectedClientID: "clt_01JTESTCLIENT", ExpectedPurpose: "export.invoices", Envelope: envRSA, Files: map[string]string{"invoices.csv": csvB64}, Expect: "valid"},
			{Name: "valid_hybrid_multifile_eddsa_mldsa65", Policy: "hybrid", ExpectedIssuer: issuer, ExpectedClientID: "clt_01JTESTCLIENT", ExpectedPurpose: "export.invoices", Envelope: envHybridEd, Files: map[string]string{"invoices.csv": csvB64, "meta/summary.json": jsonB64}, Expect: "valid", ExpectHybrid: true},
			{Name: "valid_hybrid_rs256_mldsa65", Policy: "hybrid", ExpectedIssuer: issuer, ExpectedClientID: "clt_01JTESTCLIENT", ExpectedPurpose: "export.invoices", Envelope: envHybridRSA, Files: map[string]string{"invoices.csv": csvB64}, Expect: "valid", ExpectHybrid: true},
			{Name: "valid_pq_only", Policy: "pq", ExpectedIssuer: issuer, Envelope: envPQOnly, Files: map[string]string{"invoices.csv": csvB64}, Expect: "valid"},
			{Name: "classical_only_refused_under_hybrid_policy", Policy: "hybrid", Envelope: envEd, Files: map[string]string{"invoices.csv": csvB64}, Expect: "policy_not_met"},
			{Name: "pq_only_refused_under_classical_policy", Policy: "classical", Envelope: envPQOnly, Files: map[string]string{"invoices.csv": csvB64}, Expect: "policy_not_met"},
			{Name: "tampered_file_content", Policy: "hybrid", Envelope: envHybridEd, Files: map[string]string{"invoices.csv": csvB64, "meta/summary.json": base64.StdEncoding.EncodeToString([]byte(`{"count":9,"currency":"EUR"}`))}, Expect: "digest_mismatch"},
			{Name: "tampered_signature", Policy: "classical", Envelope: envTamperedSig, Files: map[string]string{"invoices.csv": csvB64}, Expect: "invalid_signature"},
			{Name: "short_mldsa65_signature", Policy: "pq", Envelope: envShortPQ, Files: map[string]string{"invoices.csv": csvB64}, Expect: "invalid_signature"},
			{Name: "key_alg_mismatch", Policy: "classical", Envelope: envAlgMismatch, Files: map[string]string{"invoices.csv": csvB64}, Expect: "key_alg_mismatch"},
			{Name: "unsupported_alg_hs256", Policy: "classical", Envelope: envBadAlg, Files: map[string]string{"invoices.csv": csvB64}, Expect: "unsupported_alg"},
			{Name: "wrong_client_id", Policy: "classical", ExpectedClientID: "clt_OTHER", Envelope: envEd, Files: map[string]string{"invoices.csv": csvB64}, Expect: "client_mismatch"},
			{Name: "wrong_purpose", Policy: "classical", ExpectedPurpose: "export.payroll", Envelope: envEd, Files: map[string]string{"invoices.csv": csvB64}, Expect: "purpose_mismatch"},
			{Name: "wrong_issuer", Policy: "classical", ExpectedIssuer: "https://evil.example.test", Envelope: envEd, Files: map[string]string{"invoices.csv": csvB64}, Expect: "issuer_mismatch"},
		},
	}

	// Build signed ZIP vectors.
	var zipBuf bytes.Buffer
	if _, _, err := filesign.WriteSignedZip(&zipBuf, []*filesign.SigningKey{edKey, pqKey}, []filesign.FileInput{
		{Path: "invoices.csv", ContentType: "text/csv", Reader: bytes.NewReader(csvBytes)},
		{Path: "meta/summary.json", ContentType: "application/json", Reader: bytes.NewReader(jsonBytes)},
	}, opts); err != nil {
		t.Fatal(err)
	}
	validZip := zipBuf.Bytes()
	smuggledZip := cloneZipWithExtra(t, validZip, "extra.txt", []byte("unsigned"))
	tamperedZip := cloneZipReplacing(t, validZip, "invoices.csv", []byte("id,amount\ninv_1,999.00\ninv_2,250.50\n"))
	truncatedZip := cloneZipReplacing(t, validZip, "invoices.csv", []byte("id,amount\ninv_1,100.00\n"))
	zipSlipZip := cloneZipWithExtra(t, validZip, "../evil.txt", []byte("x"))

	zv := zipVector{
		Description: "Shared conformance vectors for signed ZIP bundles (META-INF/signature.fcsig.json).",
		JWKS:        jwksBytes,
		Cases: []zipCase{
			{Name: "valid_hybrid_multifile_zip", Policy: "hybrid", ExpectedClientID: "clt_01JTESTCLIENT", ExpectedPurpose: "export.invoices", ZipBase64: base64.StdEncoding.EncodeToString(validZip), Expect: "valid", ExpectHybrid: true},
			{Name: "valid_zip_classical_policy", Policy: "classical", ExpectedClientID: "clt_01JTESTCLIENT", ExpectedPurpose: "export.invoices", ZipBase64: base64.StdEncoding.EncodeToString(validZip), Expect: "valid", ExpectHybrid: true},
			{Name: "smuggled_unsigned_entry", Policy: "hybrid", ZipBase64: base64.StdEncoding.EncodeToString(smuggledZip), Expect: "unexpected_file"},
			{Name: "tampered_entry_content", Policy: "hybrid", ZipBase64: base64.StdEncoding.EncodeToString(tamperedZip), Expect: "digest_mismatch"},
			{Name: "truncated_entry_size_mismatch", Policy: "hybrid", ZipBase64: base64.StdEncoding.EncodeToString(truncatedZip), Expect: "size_mismatch"},
			{Name: "zip_slip_path", Policy: "classical", ZipBase64: base64.StdEncoding.EncodeToString(zipSlipZip), Expect: "invalid_path"},
		},
	}

	dir := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", "filesign")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeJSON := func(name string, v any) {
		b, err := json.MarshalIndent(v, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeJSON("fcsig-v1.json", fv)
	writeJSON("zip-v1.json", zv)
}
