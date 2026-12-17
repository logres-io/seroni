package pgp_test

import (
	"bytes"
	"crypto"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/ProtonMail/go-crypto/openpgp"
	"github.com/ProtonMail/go-crypto/openpgp/armor"
	"github.com/ProtonMail/go-crypto/openpgp/packet"

	"seroni.logres.io/go/filesign/pgp"
	"seroni.logres.io/go/internal/conformance"
)

const pgpMessagesVector = "filesign/pgp-messages.json"

type pgpMessagesFile struct {
	Description   string            `json:"description"`
	Now           string            `json:"now"`
	PayloadBase64 string            `json:"payloadBase64"`
	Cases         []pgpMessagesCase `json:"cases"`
}

type pgpMessagesCase struct {
	Name          string `json:"name"`
	PublicKeyASC  string `json:"publicKeyAsc"`
	MessageBase64 string `json:"messageBase64"`
	Expect        string `json:"expect"`
	Signer        string `json:"signer,omitempty"`
}

func TestConformanceVectors_PGPMessages(t *testing.T) {
	t.Parallel()
	var v pgpMessagesFile
	conformance.ReadJSON(t, pgpMessagesVector, &v)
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
			ring, err := pgp.ParseKeyRing([]byte(c.PublicKeyASC))
			if err != nil {
				t.Fatal(err)
			}
			message, err := base64.StdEncoding.DecodeString(c.MessageBase64)
			if err != nil {
				t.Fatal(err)
			}
			signer, got, err := pgp.VerifyInline(message, pgp.VerifyOptions{KeyRing: ring, VerifyTime: now})
			if err != nil {
				if pgp.ReasonOf(err) != c.Expect {
					t.Fatalf("got %q (%v), want %q", pgp.ReasonOf(err), err, c.Expect)
				}
				return
			}
			if c.Expect != "valid" || signer.Fingerprint != c.Signer || !bytes.Equal(got, payload) {
				t.Fatalf("valid, signer %s, payload %q; want %q, signer %s", signer.Fingerprint, got, c.Expect, c.Signer)
			}
		})
	}
}

// TestPGPMessages_WriteVectors makes the vector; the private keys are thrown away.
func TestPGPMessages_WriteVectors(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/" + pgpMessagesVector)
	}
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	cfg := &packet.Config{
		Time:        func() time.Time { return now.Add(-time.Hour) },
		DefaultHash: crypto.SHA256,
		Algorithm:   packet.PubKeyAlgoEdDSA,
	}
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
	ring := func(keys ...*openpgp.Entity) string {
		var buf bytes.Buffer
		w, err := armor.Encode(&buf, openpgp.PublicKeyType, nil)
		must(err)
		for _, e := range keys {
			must(e.Serialize(w))
		}
		must(w.Close())
		return buf.String()
	}
	payload := []byte("BATCH_ID,AMOUNT\nB001,1234.56\n")
	// message writes one one-pass signature per signer, the first the outermost.
	message := func(data []byte, allLast bool, signers ...*openpgp.Entity) []byte {
		var buf bytes.Buffer
		for i, e := range signers {
			must((&packet.OnePassSignature{
				Version: 3, SigType: packet.SigTypeBinary, Hash: crypto.SHA256,
				PubKeyAlgo: e.PrimaryKey.PubKeyAlgo, KeyId: e.PrimaryKey.KeyId,
				IsLast: allLast || i == len(signers)-1,
			}).Serialize(&buf))
		}
		literal, err := packet.SerializeLiteral(nopWriteCloser{&buf}, true, "batch.csv", 0)
		must(err)
		_, err = literal.Write(data)
		must(err)
		must(literal.Close())
		for _, signer := range slices.Backward(signers) {
			must(openpgp.DetachSign(&buf, signer, bytes.NewReader(payload), cfg))
		}
		return buf.Bytes()
	}

	inner, outer, stranger := entity("Inner"), entity("Outer"), entity("Stranger")
	innerID := hex.EncodeToString(inner.PrimaryKey.Fingerprint)
	v := pgpMessagesFile{
		Description:   "Inline OpenPGP messages with more than one signer. The innermost signer, whose one-pass signature is the last before the data, is the one that counts. Public keys only.",
		Now:           now.Format(time.RFC3339),
		PayloadBase64: base64.StdEncoding.EncodeToString(payload),
	}
	two := message(payload, false, outer, inner)
	for _, c := range []struct {
		name, keys string
		message    []byte
		expect     string
	}{
		{"one_signer", ring(inner), message(payload, false, inner), "valid"},
		{"two_signers_both_known", ring(outer, inner), two, "valid"},
		{"two_signers_inner_known", ring(inner), two, "valid"},
		{"two_signers_outer_known", ring(outer), two, "invalid_signature"},
		{"two_signers_none_known", ring(stranger), two, "untrusted_signer"},
		{"three_signers_inner_known", ring(inner), message(payload, false, stranger, outer, inner), "valid"},
		{"two_signers_changed_data", ring(outer, inner), message([]byte("BATCH_ID,AMOUNT\nB001,9999.99\n"), false, outer, inner), "invalid_signature"},
		{"two_signers_both_called_last", ring(outer, inner), message(payload, true, outer, inner), "invalid_signature"},
	} {
		one := pgpMessagesCase{Name: c.name, PublicKeyASC: c.keys, MessageBase64: base64.StdEncoding.EncodeToString(c.message), Expect: c.expect}
		if c.expect == "valid" {
			one.Signer = innerID
		}
		v.Cases = append(v.Cases, one)
	}

	b, err := json.MarshalIndent(v, "", "  ")
	must(err)
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", filepath.FromSlash(pgpMessagesVector))
	must(os.WriteFile(path, append(b, '\n'), 0o644))
}
