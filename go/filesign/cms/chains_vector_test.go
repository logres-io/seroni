package cms

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/internal/conformance"
)

const cmsChainsVector = "filesign/cms-chains.json"

type cmsChainsFile struct {
	Description   string          `json:"description"`
	Now           string          `json:"now"`
	PayloadBase64 string          `json:"payloadBase64"`
	Cases         []cmsChainsCase `json:"cases"`
}

type cmsChainsCase struct {
	Name            string `json:"name"`
	RootPEM         string `json:"rootPem"`
	SignatureBase64 string `json:"signatureBase64"`
	Expect          string `json:"expect"`
}

func TestConformanceVectors_CMSChains(t *testing.T) {
	t.Parallel()
	runCMSChains(t, cmsChainsVector)
}

func runCMSChains(t *testing.T, file string) {
	t.Helper()
	var v cmsChainsFile
	conformance.ReadJSON(t, file, &v)
	now, err := time.Parse(time.RFC3339, v.Now)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := base64.StdEncoding.DecodeString(v.PayloadBase64)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			roots := x509.NewCertPool()
			if !roots.AppendCertsFromPEM([]byte(c.RootPEM)) {
				t.Fatal("no root certificate")
			}
			sig, err := base64.StdEncoding.DecodeString(c.SignatureBase64)
			if err != nil {
				t.Fatal(err)
			}
			got := "valid"
			if _, err = VerifyDetached(sig, bytes.NewReader(payload), VerifyOptions{Roots: roots, VerifyTime: now}); err != nil {
				got = ReasonOf(err)
			}
			if got != c.Expect {
				t.Fatalf("got %q (%v), want %q", got, err, c.Expect)
			}
		})
	}
}

// TestCMSChains_WriteVectors makes the vector; the private keys are thrown away.
func TestCMSChains_WriteVectors(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/" + cmsChainsVector)
	}
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	newKey := func() *ecdsa.PrivateKey {
		k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		must(err)
		return k
	}
	serial := int64(0)
	issue := func(cn string, pub crypto.PublicKey, parent *x509.Certificate, key crypto.Signer, change func(*x509.Certificate)) *x509.Certificate {
		serial++
		tmpl := &x509.Certificate{
			SerialNumber: big.NewInt(serial),
			Subject:      pkix.Name{CommonName: cn},
			NotBefore:    now.Add(-time.Hour),
			NotAfter:     now.Add(24 * time.Hour),
		}
		if change != nil {
			change(tmpl)
		}
		if parent == nil {
			parent = tmpl
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, parent, pub, key)
		must(err)
		cert, err := x509.ParseCertificate(der)
		must(err)
		return cert
	}
	isCA := func(c *x509.Certificate) {
		c.IsCA, c.BasicConstraintsValid, c.KeyUsage, c.MaxPathLen = true, true, x509.KeyUsageCertSign, -1
	}
	payload := []byte("HDR;BUKRS=1000\nITEM;0001;EUR;4200.50\n")
	sum := sha256.Sum256(payload)
	v := cmsChainsFile{
		Description:   "Which certificate chains make a CMS signer trusted, given one explicit root: anchors, critical extensions, path length, name constraints, SHA-1 certificates, validity, the limit on signature checks, and the default RSA-PSS salt length.",
		Now:           now.Format(time.RFC3339),
		PayloadBase64: base64.StdEncoding.EncodeToString(payload),
	}
	add := func(name string, root *x509.Certificate, cms []byte, expect string) {
		v.Cases = append(v.Cases, cmsChainsCase{
			Name:            name,
			RootPEM:         string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: root.Raw})),
			SignatureBase64: base64.StdEncoding.EncodeToString(cms),
			Expect:          expect,
		})
	}
	leafKey := newKey()
	sign := func(leaf *x509.Certificate, others ...*x509.Certificate) []byte {
		sig, err := ecdsa.SignASN1(rand.Reader, leafKey, sum[:])
		must(err)
		bag := *leaf // buildDetachedCMS embeds Raw as it stands
		for _, o := range others {
			bag.Raw = append(bytes.Clone(bag.Raw), o.Raw...)
		}
		return buildDetachedCMS(t, &bag, oidSHA256, pkix.AlgorithmIdentifier{Algorithm: oidECDSAWithSHA256}, sig, nil)
	}
	rootKey, interKey := newKey(), newKey()
	root := issue("Acme Root", rootKey.Public(), nil, rootKey, isCA)
	inter := issue("Acme Files CA", interKey.Public(), root, rootKey, isCA)
	leafOf := func(parent *x509.Certificate, key crypto.Signer, change func(*x509.Certificate)) *x509.Certificate {
		return issue("files.acme.example.test", leafKey.Public(), parent, key, change)
	}
	unknownCritical := pkix.Extension{Id: asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 99999, 1}, Critical: true, Value: []byte{5, 0}}

	viaInter := leafOf(inter, interKey, nil)
	add("root_intermediate_leaf", root, sign(viaInter, inter), "valid")
	add("intermediate_not_sent", root, sign(viaInter), "untrusted_signer")
	add("signer_itself_is_the_root", viaInter, sign(viaInter), "valid")

	plainRoot := issue("Acme Plain", rootKey.Public(), nil, rootKey, nil)
	add("root_that_is_not_a_ca", plainRoot, sign(leafOf(plainRoot, rootKey, nil)), "untrusted_signer")
	v1Root := version1Root(t, rootKey, now)
	add("version_1_root", v1Root, sign(leafOf(v1Root, rootKey, nil)), "valid")

	add("unknown_critical_extension_in_signer", root,
		sign(leafOf(root, rootKey, func(c *x509.Certificate) { c.ExtraExtensions = []pkix.Extension{unknownCritical} })), "untrusted_signer")
	oddInter := issue("Acme Odd CA", interKey.Public(), root, rootKey, func(c *x509.Certificate) {
		isCA(c)
		c.ExtraExtensions = []pkix.Extension{unknownCritical}
	})
	add("unknown_critical_extension_in_intermediate", root, sign(leafOf(oddInter, interKey, nil), oddInter), "untrusted_signer")

	shortRoot := issue("Acme Short", rootKey.Public(), nil, rootKey, func(c *x509.Certificate) {
		isCA(c)
		c.MaxPathLen, c.MaxPathLenZero = 0, true
	})
	shortInter := issue("Acme Short CA", interKey.Public(), shortRoot, rootKey, isCA)
	add("path_longer_than_the_root_allows", shortRoot, sign(leafOf(shortInter, interKey, nil), shortInter), "untrusted_signer")

	limited := issue("Acme Limited CA", interKey.Public(), root, rootKey, func(c *x509.Certificate) {
		isCA(c)
		c.PermittedDNSDomainsCritical, c.PermittedDNSDomains = true, []string{"acme.example.test"}
	})
	add("name_outside_the_name_constraints", root, sign(leafOf(limited, interKey, func(c *x509.Certificate) {
		c.DNSNames = []string{"files.globex.example.test"}
	}), limited), "untrusted_signer")
	add("name_constraints_without_names", root, sign(leafOf(limited, interKey, nil), limited), "valid")

	add("certificate_signed_with_sha1", root,
		sign(leafOf(root, rootKey, func(c *x509.Certificate) { c.SignatureAlgorithm = x509.ECDSAWithSHA1 })), "untrusted_signer")

	expired := func(c *x509.Certificate) { c.NotAfter = now.Add(-time.Minute) }
	add("expired_signer", root, sign(leafOf(root, rootKey, expired)), "cert_expired")
	strangerKey := newKey()
	stranger := issue("Stranger", strangerKey.Public(), nil, strangerKey, isCA)
	add("expired_signer_of_an_unknown_issuer", root, sign(leafOf(stranger, strangerKey, expired)), "cert_expired")

	// Every one of these could have issued every other one: n! chains without a limit.
	loops := make([]*x509.Certificate, 20)
	for i := range loops {
		loops[i] = issue("Loop", strangerKey.Public(), nil, strangerKey, func(c *x509.Certificate) {
			isCA(c)
			c.DNSNames = []string{big.NewInt(int64(i)).String() + ".example.test"}
		})
	}
	add("intermediates_that_issue_each_other", root, sign(leafOf(loops[0], strangerKey, nil), loops...), "untrusted_signer")

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	must(err)
	rsaLeaf := issue("files-rsa.acme.example.test", rsaKey.Public(), root, rootKey, nil)
	sha256ID, err := asn1.Marshal(pkix.AlgorithmIdentifier{Algorithm: oidSHA256})
	must(err)
	params, err := asn1.Marshal(struct {
		Hash pkix.AlgorithmIdentifier `asn1:"explicit,tag:0"`
		MGF  pkix.AlgorithmIdentifier `asn1:"explicit,tag:1"`
	}{
		pkix.AlgorithmIdentifier{Algorithm: oidSHA256},
		pkix.AlgorithmIdentifier{Algorithm: oidMGF1, Parameters: asn1.RawValue{FullBytes: sha256ID}},
	})
	must(err)
	for _, c := range []struct {
		name, expect string
		salt         int
	}{
		{"rsa_pss_without_salt_length_means_20", "valid", 20},
		{"rsa_pss_without_salt_length_salt_32", "invalid_signature", 32},
	} {
		sig, err := rsa.SignPSS(rand.Reader, rsaKey, crypto.SHA256, sum[:], &rsa.PSSOptions{SaltLength: c.salt})
		must(err)
		alg := pkix.AlgorithmIdentifier{Algorithm: oidRSASSAPSS, Parameters: asn1.RawValue{FullBytes: params}}
		add(c.name, root, buildDetachedCMS(t, rsaLeaf, oidSHA256, alg, sig, nil), c.expect)
	}

	b, err := json.MarshalIndent(v, "", "  ")
	must(err)
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", filepath.FromSlash(cmsChainsVector))
	must(os.WriteFile(path, append(b, '\n'), 0o644))
}

// version1Root makes a self-signed certificate without extensions, which crypto/x509 reads but
// does not write.
func version1Root(t *testing.T, key *ecdsa.PrivateKey, now time.Time) *x509.Certificate {
	t.Helper()
	name, err := asn1.Marshal(pkix.Name{CommonName: "Acme Version 1"}.ToRDNSequence())
	if err != nil {
		t.Fatal(err)
	}
	spki, err := x509.MarshalPKIXPublicKey(key.Public())
	if err != nil {
		t.Fatal(err)
	}
	alg := pkix.AlgorithmIdentifier{Algorithm: oidECDSAWithSHA256}
	tbs, err := asn1.Marshal(struct {
		Serial    int
		Algorithm pkix.AlgorithmIdentifier
		Issuer    asn1.RawValue
		Validity  struct{ NotBefore, NotAfter time.Time }
		Subject   asn1.RawValue
		Key       asn1.RawValue
	}{
		1, alg,
		asn1.RawValue{FullBytes: name},
		struct{ NotBefore, NotAfter time.Time }{now.Add(-time.Hour), now.Add(24 * time.Hour)},
		asn1.RawValue{FullBytes: name},
		asn1.RawValue{FullBytes: spki},
	})
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(tbs)
	sig, err := ecdsa.SignASN1(rand.Reader, key, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	der, err := asn1.Marshal(struct {
		TBS       asn1.RawValue
		Algorithm pkix.AlgorithmIdentifier
		Signature asn1.BitString
	}{asn1.RawValue{FullBytes: tbs}, alg, asn1.BitString{Bytes: sig, BitLength: 8 * len(sig)}})
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return cert
}
