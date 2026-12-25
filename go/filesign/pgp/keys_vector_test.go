package pgp_test

import (
	"bytes"
	"crypto"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ProtonMail/go-crypto/openpgp"
	"github.com/ProtonMail/go-crypto/openpgp/armor"
	"github.com/ProtonMail/go-crypto/openpgp/clearsign"
	"github.com/ProtonMail/go-crypto/openpgp/packet"

	"seroni.logres.io/go/filesign/pgp"
	"seroni.logres.io/go/internal/conformance"
)

const pgpKeysVector = "filesign/pgp-keys.json"

type pgpKeysFile struct {
	Description string        `json:"description"`
	Now         string        `json:"now"`
	Cases       []pgpKeysCase `json:"cases"`
}

type pgpKeysCase struct {
	Name            string `json:"name"`
	PublicKeyASC    string `json:"publicKeyAsc"`
	Inline          bool   `json:"inline"`
	SignatureBase64 string `json:"signatureBase64"`
	PayloadBase64   string `json:"payloadBase64"`
	AllowLegacySHA1 bool   `json:"allowLegacySha1,omitempty"`
	Expect          string `json:"expect"`
}

func TestConformanceVectors_PGPKeys(t *testing.T) {
	t.Parallel()
	runPGPKeys(t, pgpKeysVector)
}

func TestConformanceVectors_PGPForms(t *testing.T) {
	t.Parallel()
	runPGPKeys(t, pgpFormsVector)
}

func TestConformanceVectors_PGPRules(t *testing.T) {
	t.Parallel()
	runPGPKeys(t, pgpRulesVector)
}

func runPGPKeys(t *testing.T, file string) {
	t.Helper()
	var v pgpKeysFile
	conformance.ReadJSON(t, file, &v)
	now, err := time.Parse(time.RFC3339, v.Now)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			ring, err := pgp.ParseKeyRing([]byte(c.PublicKeyASC))
			if err != nil {
				t.Fatal(err)
			}
			sig, err := base64.StdEncoding.DecodeString(c.SignatureBase64)
			if err != nil {
				t.Fatal(err)
			}
			payload, err := base64.StdEncoding.DecodeString(c.PayloadBase64)
			if err != nil {
				t.Fatal(err)
			}
			opts := pgp.VerifyOptions{KeyRing: ring, VerifyTime: now, AllowLegacySHA1: c.AllowLegacySHA1}
			got := payload
			if c.Inline {
				_, got, err = pgp.VerifyInline(sig, opts)
			} else {
				_, err = pgp.VerifyDetached(sig, bytes.NewReader(payload), opts)
			}
			reason := "valid"
			if err != nil {
				reason = pgp.ReasonOf(err)
			}
			if reason != c.Expect {
				t.Fatalf("got %q (%v), want %q", reason, err, c.Expect)
			}
			if reason == "valid" && !bytes.Equal(got, payload) {
				t.Fatalf("payload = %q, want %q", got, payload)
			}
		})
	}
}

// TestPGPKeys_WriteVectors makes the vector. Its keys are thrown away: only their public halves
// are written.
func TestPGPKeys_WriteVectors(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/" + pgpKeysVector)
	}
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	at := func(when time.Time) *packet.Config {
		return &packet.Config{
			Time:        func() time.Time { return when },
			DefaultHash: crypto.SHA256,
			Algorithm:   packet.PubKeyAlgoEdDSA,
		}
	}
	cfg := at(now.Add(-time.Hour))
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	entity := func(name string) *openpgp.Entity {
		e, err := openpgp.NewEntity(name, "", "files@acme.example.test", cfg)
		must(err)
		return e
	}
	bystander := entity("Bystander")
	// ring writes the keys of a case; the bystander keeps the ring usable when the key is refused.
	ring := func(write func(io.Writer) error) string {
		var buf bytes.Buffer
		w, err := armor.Encode(&buf, openpgp.PublicKeyType, nil)
		must(err)
		must(write(w))
		must(bystander.Serialize(w))
		must(w.Close())
		return buf.String()
	}
	payload := []byte("BATCH_ID,AMOUNT\nB001,1234.56\n")
	detached := func(e *openpgp.Entity, c *packet.Config) []byte {
		var buf bytes.Buffer
		must(openpgp.DetachSign(&buf, e, bytes.NewReader(payload), c))
		return buf.Bytes()
	}
	clear := func(e *openpgp.Entity, text []byte) []byte {
		var buf bytes.Buffer
		w, err := clearsign.Encode(&buf, e.PrivateKey, cfg)
		must(err)
		_, err = w.Write(text)
		must(err)
		must(w.Close())
		return buf.Bytes()
	}

	v := pgpKeysFile{
		Description: "Which OpenPGP keys may sign a file: signing subkeys, key flags, cross-signatures, revocation, unsigned additions to a key, and the types and dates of signatures. Every ring also holds a key that signs nothing. Public keys only.",
		Now:         now.Format(time.RFC3339),
	}
	add := func(name string, keys func(io.Writer) error, inline bool, sig, body []byte, expect string) {
		v.Cases = append(v.Cases, pgpKeysCase{
			Name: name, PublicKeyASC: ring(keys), Inline: inline,
			SignatureBase64: base64.StdEncoding.EncodeToString(sig),
			PayloadBase64:   base64.StdEncoding.EncodeToString(body),
			Expect:          expect,
		})
	}

	withSubkey := entity("Signing subkey")
	must(withSubkey.AddSigningSubkey(cfg))
	sub := &withSubkey.Subkeys[len(withSubkey.Subkeys)-1]
	subkeySig := detached(withSubkey, cfg)
	add("signing_subkey", withSubkey.Serialize, false, subkeySig, payload, "valid")

	cross := sub.Sig.EmbeddedSignature
	sub.Sig.EmbeddedSignature = nil
	must(sub.Sig.SignKey(sub.PublicKey, withSubkey.PrivateKey, cfg))
	add("signing_subkey_without_cross_signature", withSubkey.Serialize, false, subkeySig, payload, "untrusted_signer")
	sub.Sig.EmbeddedSignature = cross
	sub.Sig.FlagSign = false
	sub.Sig.FlagEncryptStorage = true
	must(sub.Sig.SignKey(sub.PublicKey, withSubkey.PrivateKey, cfg))
	add("subkey_not_for_signing", withSubkey.Serialize, false, subkeySig, payload, "untrusted_signer")

	plain := entity("Plain key")
	foreign := entity("Foreign")
	must(foreign.AddSigningSubkey(cfg))
	foreignSub := foreign.Subkeys[len(foreign.Subkeys)-1]
	appended := func(w io.Writer) error {
		if err := plain.Serialize(w); err != nil {
			return err
		}
		return foreignSub.PublicKey.Serialize(w)
	}
	add("subkey_added_without_signature", appended, false, detached(foreign, cfg), payload, "untrusted_signer")

	self := plain.PrimaryIdentity()
	otherName := func(w io.Writer) error {
		if err := plain.PrimaryKey.Serialize(w); err != nil {
			return err
		}
		if err := packet.NewUserId("Someone else", "", "boss@acme.example.test").Serialize(w); err != nil {
			return err
		}
		return self.SelfSignature.Serialize(w)
	}
	add("user_id_not_signed_by_the_key", otherName, false, detached(plain, cfg), payload, "untrusted_signer")

	var certification, certified bytes.Buffer
	must(self.SelfSignature.Serialize(&certification))
	must(plain.PrimaryKey.SerializeForHash(&certified))
	uid := self.UserId.Id
	certified.Write([]byte{0xb4, 0, 0, byte(len(uid) >> 8), byte(len(uid))})
	certified.WriteString(uid)
	add("certification_used_as_file_signature", plain.Serialize, false, certification.Bytes(), certified.Bytes(), "invalid_signature")

	add("signature_from_the_future", plain.Serialize, false, detached(plain, at(now.Add(time.Hour))), payload, "invalid_signature")

	noted := at(now.Add(-time.Hour))
	noted.SignatureNotations = []*packet.Notation{{Name: "limit@acme.example.test", Value: []byte("100"), IsCritical: true, IsHumanReadable: true}}
	add("unknown_critical_notation", plain.Serialize, false, detached(plain, noted), payload, "invalid_signature")

	add("second_signature_is_known", plain.Serialize, false, append(detached(foreign, cfg), detached(plain, cfg)...), payload, "valid")

	// Spaces at the end of a line are not signed and not returned; the text is not UTF-8.
	text := []byte("Stra\xdfe,1  \nB001,2\t\n")
	add("clearsigned_bytes_are_returned_exactly", plain.Serialize, true, clear(plain, text), []byte("Stra\xdfe,1\nB001,2\n"), "valid")
	commented := bytes.Replace(clear(plain, payload), []byte("Hash: SHA256\n"), []byte("Hash: SHA256\nComment: approved\n"), 1)
	add("clearsigned_with_an_unsigned_header", plain.Serialize, true, commented, nil, "malformed")

	revoked := entity("Revoked")
	revokedSig := detached(revoked, cfg)
	must(revoked.RevokeKey(packet.KeySuperseded, "", cfg))
	add("revoked_key", revoked.Serialize, false, revokedSig, payload, "invalid_signature")

	b, err := json.MarshalIndent(v, "", "  ")
	must(err)
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", filepath.FromSlash(pgpKeysVector))
	must(os.WriteFile(path, append(b, '\n'), 0o644))
}
