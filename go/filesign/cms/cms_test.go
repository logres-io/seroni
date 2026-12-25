package cms_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/filesign/cms"
	"seroni.logres.io/go/internal/conformance"
)

type cmsVector struct {
	Description string    `json:"description"`
	Now         string    `json:"now"`
	CertsPEM    []string  `json:"certsPem"`
	CACertPEM   string    `json:"caCertPem"`
	Cases       []cmsCase `json:"cases"`
}

type cmsCase struct {
	Name            string `json:"name"`
	Attached        bool   `json:"attached"`
	UseCA           bool   `json:"useCa,omitempty"`
	AllowLegacySHA1 bool   `json:"allowLegacySha1,omitempty"`
	PinSHA256       string `json:"pinSha256,omitempty"`
	SignatureBase64 string `json:"signatureBase64"`
	PayloadBase64   string `json:"payloadBase64,omitempty"`
	Expect          string `json:"expect"`
}

func TestConformanceVectors_CMSSAP(t *testing.T) {
	t.Parallel()
	runCMSVectors(t, "filesign/cms-sap.json", 13)
}

func runCMSVectors(t *testing.T, file string, count int) {
	t.Helper()
	raw := conformance.ReadFile(t, file)
	var v cmsVector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) != count {
		t.Fatalf("%s has %d cases, want %d", file, len(v.Cases), count)
	}
	now, err := time.Parse(time.RFC3339, v.Now)
	if err != nil {
		t.Fatal(err)
	}
	var pinned []*x509.Certificate
	for _, p := range v.CertsPEM {
		cs, err := cms.ParseCertificatesPEM([]byte(p))
		if err != nil {
			t.Fatal(err)
		}
		pinned = append(pinned, cs...)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(v.CACertPEM)) {
		t.Fatal("failed to parse CA cert")
	}

	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			sigBytes, err := base64.StdEncoding.DecodeString(c.SignatureBase64)
			if err != nil {
				t.Fatal(err)
			}
			opts := cms.VerifyOptions{
				VerifyTime:      now,
				AllowLegacySHA1: c.AllowLegacySHA1,
			}
			if c.UseCA {
				opts.Roots = roots
			} else {
				opts.PinnedCerts = pinned
			}
			if c.PinSHA256 != "" {
				opts.AllowedCertSHA256 = []string{c.PinSHA256}
			}

			var verifyErr error
			if c.Attached {
				_, gotPayload, err := cms.VerifyAttached(sigBytes, opts)
				verifyErr = err
				if err == nil && c.PayloadBase64 != "" {
					wantPayload, _ := base64.StdEncoding.DecodeString(c.PayloadBase64)
					if !bytes.Equal(gotPayload, wantPayload) {
						t.Fatalf("attached payload mismatch: got %q want %q", gotPayload, wantPayload)
					}
				}
			} else {
				payload, err := base64.StdEncoding.DecodeString(c.PayloadBase64)
				if err != nil {
					t.Fatal(err)
				}
				_, verifyErr = cms.VerifyDetached(sigBytes, bytes.NewReader(payload), opts)
			}

			got := "valid"
			if verifyErr != nil {
				got = cms.ReasonOf(verifyErr)
				if got == "" {
					t.Fatalf("non-VerificationError: %v", verifyErr)
				}
			}
			if got != c.Expect {
				t.Fatalf("got %q (%v), want %q", got, verifyErr, c.Expect)
			}
		})
	}
}

func TestCMSSAP_WriteVectorsWithOpenSSL(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/filesign/cms-sap.json")
	}
	if _, err := exec.LookPath("openssl"); err != nil {
		t.Fatalf("openssl required to generate real SAP CMS vectors: %v", err)
	}
	tmp := t.TempDir()
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)

	// 1. Self-signed SAP STRUST PSE RSA-2048 cert.
	rsaPriv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	sapCertPEM, sapKeyPEM, sapCert := makeCert(t, "CN=SAP-S4H-PRD-PSE", rsaPriv, rsaPriv, nil, now.Add(-time.Hour), now.Add(365*24*time.Hour), false)

	// 2. Self-signed ECDSA P-256 cert.
	ecPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ecCertPEM, ecKeyPEM, _ := makeCert(t, "CN=SAP-BTP-ECDSA", ecPriv, ecPriv, nil, now.Add(-time.Hour), now.Add(365*24*time.Hour), false)

	// 3. Partner CA + CA-signed leaf cert.
	caPriv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	caCertPEM, _, caCert := makeCert(t, "CN=Partner-Root-CA", caPriv, caPriv, nil, now.Add(-24*time.Hour), now.Add(3650*24*time.Hour), true)
	leafPriv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	leafCertPEM, leafKeyPEM, _ := makeCert(t, "CN=SAP-Bank-Export", leafPriv, caPriv, caCert, now.Add(-time.Hour), now.Add(365*24*time.Hour), false)

	// 4. Untrusted rogue cert.
	roguePriv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rogueCertPEM, rogueKeyPEM, _ := makeCert(t, "CN=Rogue-Signer", roguePriv, roguePriv, nil, now.Add(-time.Hour), now.Add(365*24*time.Hour), false)

	// 5. Expired cert (pinned, but NotAfter < now).
	expPriv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	expCertPEM, expKeyPEM, _ := makeCert(t, "CN=Expired-SAP-PSE", expPriv, expPriv, nil, now.Add(-48*time.Hour), now.Add(-time.Hour), false)

	payload := []byte("HDR;BUKRS=1000;DATE=20261209\nITEM;0001;EUR;4200.50\n")
	payloadPath := filepath.Join(tmp, "sap_export.txt")
	if err := os.WriteFile(payloadPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	writePair := func(prefix string, certPEM, keyPEM []byte) (string, string) {
		cp := filepath.Join(tmp, prefix+".crt")
		kp := filepath.Join(tmp, prefix+".key")
		if err := os.WriteFile(cp, certPEM, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(kp, keyPEM, 0o600); err != nil {
			t.Fatal(err)
		}
		return cp, kp
	}
	sapC, sapK := writePair("sap", sapCertPEM, sapKeyPEM)
	ecC, ecK := writePair("ec", ecCertPEM, ecKeyPEM)
	leafC, leafK := writePair("leaf", leafCertPEM, leafKeyPEM)
	rogueC, rogueK := writePair("rogue", rogueCertPEM, rogueKeyPEM)
	expC, expK := writePair("exp", expCertPEM, expKeyPEM)

	opensslSign := func(args ...string) []byte {
		outPath := filepath.Join(tmp, "out_"+randomHex(t))
		full := append([]string{"cms", "-sign", "-binary", "-in", payloadPath, "-out", outPath}, args...)
		cmd := exec.Command("openssl", full...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("openssl %v: %v\n%s", full, err, out)
		}
		b, err := os.ReadFile(outPath)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}

	detachedDER := opensslSign("-signer", sapC, "-inkey", sapK, "-md", "sha256", "-outform", "DER")
	detachedPEM := opensslSign("-signer", sapC, "-inkey", sapK, "-md", "sha256", "-outform", "PEM")
	detachedBareB64 := []byte(base64.StdEncoding.EncodeToString(detachedDER))
	attachedDER := opensslSign("-signer", sapC, "-inkey", sapK, "-md", "sha256", "-nodetach", "-outform", "DER")
	attachedStreamBER := opensslSign("-signer", sapC, "-inkey", sapK, "-md", "sha256", "-nodetach", "-stream", "-outform", "DER")
	ecAttachedDER := opensslSign("-signer", ecC, "-inkey", ecK, "-md", "sha256", "-nodetach", "-outform", "DER")
	caDetachedDER := opensslSign("-signer", leafC, "-inkey", leafK, "-md", "sha256", "-outform", "DER")
	rogueDetachedDER := opensslSign("-signer", rogueC, "-inkey", rogueK, "-md", "sha256", "-outform", "DER")
	expiredDetachedDER := opensslSign("-signer", expC, "-inkey", expK, "-md", "sha256", "-outform", "DER")
	sha1DetachedDER := opensslSign("-signer", sapC, "-inkey", sapK, "-md", "sha1", "-outform", "DER")

	sapSum := sha256.Sum256(sapCert.Raw)
	sapPinHex := hex.EncodeToString(sapSum[:])

	payB64 := base64.StdEncoding.EncodeToString(payload)
	tamperedB64 := base64.StdEncoding.EncodeToString([]byte("HDR;BUKRS=1000;DATE=20261209\nITEM;0001;EUR;9999.99\n"))

	cv := cmsVector{
		Description: "Shared SAP SSF / STRUST CMS (PKCS#7 RFC 5652) conformance vectors generated with OpenSSL cms -sign. Public certificates only.",
		Now:         now.Format(time.RFC3339),
		CertsPEM:    []string{string(sapCertPEM), string(ecCertPEM), string(expCertPEM)},
		CACertPEM:   string(caCertPEM),
		Cases: []cmsCase{
			{Name: "valid_detached_der_pinned_sap_pse", SignatureBase64: base64.StdEncoding.EncodeToString(detachedDER), PayloadBase64: payB64, PinSHA256: sapPinHex, Expect: "valid"},
			{Name: "valid_detached_pem_pinned_sap_pse", SignatureBase64: base64.StdEncoding.EncodeToString(detachedPEM), PayloadBase64: payB64, Expect: "valid"},
			{Name: "valid_detached_bare_base64_sap_abap", SignatureBase64: base64.StdEncoding.EncodeToString(detachedBareB64), PayloadBase64: payB64, Expect: "valid"},
			{Name: "valid_attached_p7m_rsa_sha256", Attached: true, SignatureBase64: base64.StdEncoding.EncodeToString(attachedDER), PayloadBase64: payB64, Expect: "valid"},
			{Name: "valid_attached_p7m_ber_streamed", Attached: true, SignatureBase64: base64.StdEncoding.EncodeToString(attachedStreamBER), PayloadBase64: payB64, Expect: "valid"},
			{Name: "valid_attached_p7m_ecdsa_p256", Attached: true, SignatureBase64: base64.StdEncoding.EncodeToString(ecAttachedDER), PayloadBase64: payB64, Expect: "valid"},
			{Name: "valid_detached_ca_chain", UseCA: true, SignatureBase64: base64.StdEncoding.EncodeToString(caDetachedDER), PayloadBase64: payB64, Expect: "valid"},
			{Name: "tampered_payload_detached", SignatureBase64: base64.StdEncoding.EncodeToString(detachedDER), PayloadBase64: tamperedB64, Expect: "digest_mismatch"},
			{Name: "untrusted_rogue_signer", SignatureBase64: base64.StdEncoding.EncodeToString(rogueDetachedDER), PayloadBase64: payB64, Expect: "untrusted_signer"},
			{Name: "expired_pinned_cert", SignatureBase64: base64.StdEncoding.EncodeToString(expiredDetachedDER), PayloadBase64: payB64, Expect: "cert_expired"},
			{Name: "pin_sha256_mismatch", SignatureBase64: base64.StdEncoding.EncodeToString(detachedDER), PayloadBase64: payB64, PinSHA256: "0000000000000000000000000000000000000000000000000000000000000000", Expect: "pin_mismatch"},
			{Name: "sha1_refused_by_default", SignatureBase64: base64.StdEncoding.EncodeToString(sha1DetachedDER), PayloadBase64: payB64, Expect: "unsupported_alg"},
			{Name: "sha1_accepted_when_opted_in", AllowLegacySHA1: true, SignatureBase64: base64.StdEncoding.EncodeToString(sha1DetachedDER), PayloadBase64: payB64, Expect: "valid"},
		},
	}

	dir := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", "filesign")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	b, err := json.MarshalIndent(cv, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "cms-sap.json"), append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

func makeCert(t *testing.T, cn string, subjectKey, issuerKey any, parent *x509.Certificate, notBefore, notAfter time.Time, isCA bool) ([]byte, []byte, *x509.Certificate) {
	t.Helper()
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: cn},
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  isCA,
		SubjectKeyId:          serial.FillBytes(make([]byte, 20)),
	}
	if isCA {
		tmpl.KeyUsage |= x509.KeyUsageCertSign | x509.KeyUsageCRLSign
	}
	var pub any
	switch k := subjectKey.(type) {
	case *rsa.PrivateKey:
		pub = &k.PublicKey
	case *ecdsa.PrivateKey:
		pub = &k.PublicKey
	default:
		t.Fatalf("unsupported key %T", subjectKey)
	}
	signerTemplate := tmpl
	if parent != nil {
		signerTemplate = parent
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, signerTemplate, pub, issuerKey)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyDER, err := x509.MarshalPKCS8PrivateKey(subjectKey)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	return certPEM, keyPEM, cert
}

func randomHex(t *testing.T) string {
	t.Helper()
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b[:])
}
