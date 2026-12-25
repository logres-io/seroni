package cms_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/internal/conformance"
)

// The other ways in which OpenSSL and SAP write a signature: RSA-PSS with every salt length, signers named by their key, several
// signers, signatures without attributes, other digests and curves, and files that are damaged.
func TestConformanceVectors_CMSForms(t *testing.T) {
	t.Parallel()
	runCMSVectors(t, "filesign/cms-forms.json", formsCount)
}

const formsCount = 56

func TestCMSForms_WriteVectorsWithOpenSSL(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/filesign/cms-forms.json")
	}
	tmp := t.TempDir()
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	from, until := now.Add(-time.Hour), now.Add(365*24*time.Hour)

	type signer struct{ cert, key, pem string }
	write := func(name string, key any) signer {
		certPEM, keyPEM, _ := makeCert(t, "CN="+name, key, key, nil, from, until, false)
		s := signer{filepath.Join(tmp, name+".crt"), filepath.Join(tmp, name+".key"), string(certPEM)}
		for path, b := range map[string][]byte{s.cert: certPEM, s.key: keyPEM} {
			if err := os.WriteFile(path, b, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return s
	}
	rsaKey := func(bits int) *rsa.PrivateKey {
		k, err := rsa.GenerateKey(rand.Reader, bits)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	ecKey := func(c elliptic.Curve) *ecdsa.PrivateKey {
		k, err := ecdsa.GenerateKey(c, rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	plain := write("Forms-RSA", rsaKey(2048))
	// With these RSA-PSS leaves a whole byte, and one bit, of the first byte unused.
	odd := write("Forms-RSA-2049", rsaKey(2049))
	wide := write("Forms-RSA-2050", rsaKey(2050))
	p256 := write("Forms-P256", ecKey(elliptic.P256()))
	p384 := write("Forms-P384", ecKey(elliptic.P384()))
	other := write("Forms-Unknown", rsaKey(2048))
	caKey := rsaKey(2048)
	caPEM, _, _ := makeCert(t, "CN=Forms-CA", caKey, caKey, nil, from, until, true)

	file := []byte("HDR;BUKRS=2000;DATE=20261209\nITEM;0001;EUR;17.25\n")
	changed := []byte("HDR;BUKRS=2000;DATE=20261209\nITEM;0001;EUR;97.25\n")
	in, empty := filepath.Join(tmp, "in"), filepath.Join(tmp, "empty")
	for path, b := range map[string][]byte{in: file, empty: nil} {
		if err := os.WriteFile(path, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	signFile := func(path string, args ...string) []byte {
		out := filepath.Join(tmp, "out")
		full := append([]string{"cms", "-sign", "-binary", "-in", path, "-out", out}, args...)
		if msg, err := exec.Command("openssl", full...).CombinedOutput(); err != nil {
			t.Fatalf("openssl %v: %v\n%s", full, err, msg)
		}
		b, err := os.ReadFile(out)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	by := func(s signer, md string, more ...string) []string {
		return append([]string{"-signer", s.cert, "-inkey", s.key, "-md", md, "-outform", "DER"}, more...)
	}
	sign := func(s signer, md string, more ...string) []byte { return signFile(in, by(s, md, more...)...) }
	pss := func(salt string) []string {
		return []string{"-keyopt", "rsa_padding_mode:pss", "-keyopt", "rsa_pss_saltlen:" + salt}
	}

	v := cmsVector{
		Description: "Other forms of CMS signatures (RFC 5652) made with OpenSSL cms -sign: RSA-PSS salts, key identifiers, several signers, no attributes, other digests and curves, damaged files. Public certificates only.",
		Now:         now.Format(time.RFC3339),
		CertsPEM:    []string{plain.pem, odd.pem, wide.pem, p256.pem, p384.pem},
		CACertPEM:   string(caPEM),
	}
	b64 := base64.StdEncoding.EncodeToString
	add := func(name, expect string, attached bool, sig, payload []byte) *cmsCase {
		v.Cases = append(v.Cases, cmsCase{Name: name, Attached: attached, SignatureBase64: b64(sig), PayloadBase64: b64(payload), Expect: expect})
		return &v.Cases[len(v.Cases)-1]
	}

	for _, s := range []struct {
		name string
		by   signer
	}{{"rsa_2048", plain}, {"rsa_2049", odd}, {"rsa_2050", wide}} {
		add("valid_"+s.name+"_pkcs1", "valid", false, sign(s.by, "sha256"), file)
		for _, salt := range []string{"digest", "20", "0", "max"} {
			add("valid_"+s.name+"_pss_salt_"+salt, "valid", false, sign(s.by, "sha256", pss(salt)...), file)
		}
	}
	add("valid_rsa_pss_sha384", "valid", false, sign(plain, "sha384", pss("digest")...), file)
	add("valid_rsa_pss_sha512", "valid", false, sign(plain, "sha512", pss("digest")...), file)
	add("rsa_pss_sha1_refused_by_default", "unsupported_alg", false, sign(plain, "sha1", pss("digest")...), file)
	add("rsa_pss_sha1_accepted_when_opted_in", "valid", false, sign(plain, "sha1", pss("digest")...), file).AllowLegacySHA1 = true
	add("rsa_pss_two_hashes", "unsupported_alg", false, sign(plain, "sha256", append(pss("digest"), "-keyopt", "rsa_mgf1_md:sha512")...), file)
	add("valid_rsa_sha384", "valid", false, sign(plain, "sha384"), file)
	add("valid_rsa_sha512", "valid", false, sign(plain, "sha512"), file)
	for _, md := range []string{"sha256", "sha384", "sha512"} {
		add("valid_p256_"+md, "valid", false, sign(p256, md), file)
		add("valid_p384_"+md, "valid", false, sign(p384, md), file)
	}
	add("valid_p256_sha1_when_opted_in", "valid", false, sign(p256, "sha1"), file).AllowLegacySHA1 = true

	add("valid_signer_named_by_key", "valid", false, sign(p256, "sha256", "-keyid"), file)
	add("valid_certificate_left_out", "valid", false, sign(plain, "sha256", "-nocerts"), file)
	add("valid_named_by_key_and_left_out", "valid", false, sign(plain, "sha256", "-nocerts", "-keyid"), file)
	add("unknown_signer_left_out", "signer_not_found", false, sign(other, "sha256", "-nocerts"), file)
	add("unknown_signer_named_by_key_and_left_out", "signer_not_found", false, sign(other, "sha256", "-nocerts", "-keyid"), file)
	add("signer_not_from_the_authority", "untrusted_signer", false, sign(plain, "sha256"), file).UseCA = true

	both := []string{"-signer", plain.cert, "-inkey", plain.key, "-signer", p256.cert, "-inkey", p256.key, "-md", "sha256", "-outform", "DER"}
	add("valid_two_signers", "valid", false, signFile(in, both...), file)
	add("two_signers_one_unknown", "untrusted_signer", false, signFile(in, "-signer", plain.cert, "-inkey", plain.key, "-signer", other.cert, "-inkey", other.key, "-md", "sha256", "-outform", "DER"), file)
	add("two_signers_changed_file", "digest_mismatch", false, signFile(in, both...), changed)

	bare := sign(plain, "sha256", "-noattr")
	add("valid_without_attributes", "valid", false, bare, file)
	add("valid_without_attributes_p384", "valid", false, sign(p384, "sha384", "-noattr"), file)
	add("without_attributes_changed_file", "invalid_signature", false, bare, changed)
	add("valid_attached_without_attributes", "valid", true, sign(plain, "sha256", "-noattr", "-nodetach"), file)
	add("valid_empty_file", "valid", false, signFile(empty, by(plain, "sha256")...), nil)
	add("valid_attached_pss", "valid", true, sign(plain, "sha256", append(pss("digest"), "-nodetach")...), file)
	add("valid_attached_streamed_p384", "valid", true, sign(p384, "sha384", "-nodetach", "-stream"), file)

	good, inside := sign(plain, "sha256"), sign(plain, "sha256", "-nodetach")
	add("attached_given_as_detached", "unexpected_content", false, inside, file)
	add("detached_given_as_attached", "missing_content", true, good, file)
	broken := append([]byte(nil), good...)
	broken[len(broken)-1] ^= 1
	add("changed_signature", "invalid_signature", false, broken, file)
	add("bytes_after_the_end", "malformed", false, append(append([]byte(nil), good...), 0), file)
	add("cut_off", "malformed", false, good[:len(good)-1], file)
	add("changed_file_inside", "digest_mismatch", true, []byte(strings.Replace(string(inside), ";17.25", ";97.25", 1)), changed)
	add("not_a_signature", "malformed", false, []byte("HDR;BUKRS=2000"), file)
	add("empty_signature", "malformed", false, nil, file)
	add("another_kind_of_pem", "malformed", false, []byte(plain.pem), file)

	// As mail programs and ABAP write it: lines that end with a carriage return.
	lines := func(b []byte) string {
		text, out := b64(b), ""
		for len(text) > 64 {
			out, text = out+text[:64]+"\r\n", text[64:]
		}
		return out + text + "\r\n"
	}
	add("valid_base64_in_lines", "valid", false, []byte(lines(good)), file)
	add("valid_pem_in_windows_lines", "valid", false, []byte("-----BEGIN PKCS7-----\r\n"+lines(good)+"-----END PKCS7-----\r\n"), file)

	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", "filesign", "cms-forms.json")
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("%d cases", len(v.Cases))
}
