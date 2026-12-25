package pgp_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/internal/conformance"
)

const pgpFormsVector = "filesign/pgp-forms.json"

// TestPGPForms_WriteVectorsWithGnuPG makes the vector with the real gpg. Its keys are thrown away.
func TestPGPForms_WriteVectorsWithGnuPG(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/" + pgpFormsVector)
	}
	// The path of the agent's socket must be short.
	home, err := os.MkdirTemp("/tmp", "gpg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = exec.Command("gpgconf", "--homedir", home, "--kill", "all").Run()
		_ = os.RemoveAll(home)
	})
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	run := func(at time.Time, in []byte, args ...string) []byte {
		t.Helper()
		full := append([]string{
			"--homedir", home, "--batch", "--yes", "--no-tty", "--quiet", "--pinentry-mode", "loopback", "--passphrase", "", "--trust-model", "always",
			"--faked-system-time", at.Format("20060102T150405") + "!",
		}, args...)
		cmd := exec.Command("gpg", full...)
		cmd.Stdin = bytes.NewReader(in)
		var out, msg bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &msg
		if err := cmd.Run(); err != nil {
			t.Fatalf("gpg %v: %v\n%s", args, err, msg.String())
		}
		return out.Bytes()
	}
	before := now.Add(-time.Hour)
	payload := []byte("BATCH_ID,AMOUNT\nB001,1234.56\n")
	windows := bytes.ReplaceAll(payload, []byte("\n"), []byte("\r\n"))
	changed := bytes.Replace(payload, []byte("1234"), []byte("9234"), 1)

	v := pgpKeysFile{
		Description: "OpenPGP signatures as GnuPG writes them: RSA, ECDSA and Ed25519 keys, SHA-384 and SHA-512, text signatures, compressed and armored messages, messages of unknown length, expired keys and signatures, damaged files. Public keys only.",
		Now:         now.Format(time.RFC3339),
	}
	mail := func(name string) string { return name + "@acme.example.test" }
	public := map[string]string{}
	key := func(name, algorithm, expire string) string {
		run(before, nil, "--quick-generate-key", "Acme "+name+" <"+mail(name)+">", algorithm, "sign", expire)
		public[name] = string(run(now, nil, "--armor", "--export", mail(name)))
		return name
	}
	sign := func(name string, in []byte, args ...string) []byte {
		return run(before, in, append([]string{"--local-user", mail(name)}, args...)...)
	}
	add := func(name, expect, by string, inline bool, sig, body []byte) *pgpKeysCase {
		v.Cases = append(v.Cases, pgpKeysCase{
			Name: name, PublicKeyASC: public[by], Inline: inline,
			SignatureBase64: base64.StdEncoding.EncodeToString(sig),
			PayloadBase64:   base64.StdEncoding.EncodeToString(body),
			Expect:          expect,
		})
		return &v.Cases[len(v.Cases)-1]
	}

	// The last line end of a clearsigned text is not signed, so it is not returned.
	for _, k := range []struct{ name, algorithm string }{
		{"rsa2048", "rsa2048"}, {"rsa3072", "rsa3072"}, {"p256", "nistp256"}, {"p384", "nistp384"}, {"ed25519", "ed25519"},
	} {
		key(k.name, k.algorithm, "never")
		add(k.name+"_detached", "valid", k.name, false, sign(k.name, payload, "--detach-sign"), payload)
		add(k.name+"_clearsigned", "valid", k.name, true, sign(k.name, payload, "--clearsign"), bytes.TrimSuffix(payload, []byte("\n")))
		add(k.name+"_message", "valid", k.name, true, sign(k.name, payload, "--sign"), payload)
		add(k.name+"_changed_file", "invalid_signature", k.name, false, sign(k.name, payload, "--detach-sign"), changed)
	}
	const rsa, ed = "rsa2048", "ed25519"
	add("sha384", "valid", rsa, false, sign(rsa, payload, "--digest-algo", "SHA384", "--detach-sign"), payload)
	add("sha512", "valid", rsa, false, sign(rsa, payload, "--digest-algo", "SHA512", "--detach-sign"), payload)
	sha1 := sign(rsa, payload, "--digest-algo", "SHA1", "--detach-sign")
	add("sha1_refused_by_default", "unsupported_alg", rsa, false, sha1, payload)
	add("sha1_accepted_when_opted_in", "valid", rsa, false, sha1, payload).AllowLegacySHA1 = true
	add("sha224_refused", "unsupported_alg", rsa, false, sign(rsa, payload, "--digest-algo", "SHA224", "--detach-sign"), payload)

	text := sign(ed, payload, "--textmode", "--detach-sign")
	add("text_signature", "valid", ed, false, text, payload)
	add("text_signature_of_a_file_with_windows_lines", "valid", ed, false, text, windows)
	add("text_signature_changed_file", "invalid_signature", ed, false, text, changed)
	add("binary_signature_of_a_file_with_windows_lines", "invalid_signature", ed, false, sign(ed, payload, "--detach-sign"), windows)

	for _, algorithm := range []string{"zip", "zlib", "uncompressed"} {
		add("message_"+algorithm, "valid", ed, true, sign(ed, payload, "--compress-algo", algorithm, "--sign"), payload)
	}
	add("message_armored", "valid", ed, true, sign(ed, payload, "--armor", "--sign"), payload)
	add("message_armored_with_something_after_it", "malformed", ed, true, append(sign(ed, payload, "--armor", "--sign"), "approved\n"...), nil)
	long := bytes.Repeat([]byte("B001,1234.56,ACME\n"), 1200)
	add("message_of_unknown_length", "valid", ed, true, sign(ed, long, "--compress-algo", "uncompressed", "--sign"), long)
	add("message_without_a_signature", "malformed", ed, true, sign(ed, payload, "--store"), nil)
	add("empty_file", "valid", ed, false, sign(ed, nil, "--detach-sign"), nil)
	dashes := []byte("- one\n-- two\n-----BEGIN PGP SIGNATURE-----\nFrom here\n\n")
	add("clearsigned_with_dashes", "valid", ed, true, sign(ed, dashes, "--clearsign"), bytes.TrimSuffix(dashes, []byte("\n")))

	armored := sign(ed, payload, "--armor", "--detach-sign")
	add("armored_with_windows_lines", "valid", ed, false, bytes.ReplaceAll(armored, []byte("\n"), []byte("\r\n")), payload)
	add("armored_with_something_after_it", "malformed", ed, false, append(bytes.Clone(armored), "approved\n"...), payload)
	good := sign(ed, payload, "--detach-sign")
	add("cut_off", "malformed", ed, false, good[:len(good)-70], payload)
	add("not_a_signature", "malformed", ed, false, payload, payload)
	add("by_another_key", "untrusted_signer", rsa, false, good, payload)

	key("expired", "ed25519", "seconds=1800")
	add("key_that_expired", "invalid_signature", "expired", false, sign("expired", payload, "--detach-sign"), payload)
	key("valid", "ed25519", "seconds=7200")
	add("key_that_expires_later", "valid", "valid", false, sign("valid", payload, "--detach-sign"), payload)
	add("signature_that_expired", "invalid_signature", ed, false, sign(ed, payload, "--default-sig-expire", "seconds=1800", "--detach-sign"), payload)
	add("signature_that_expires_later", "valid", ed, false, sign(ed, payload, "--default-sig-expire", "seconds=7200", "--detach-sign"), payload)

	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", filepath.FromSlash(pgpFormsVector))
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("%d cases", len(v.Cases))
}
