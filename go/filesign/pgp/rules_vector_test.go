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
	"github.com/ProtonMail/go-crypto/openpgp/packet"

	"seroni.logres.io/go/internal/conformance"
)

const pgpRulesVector = "filesign/pgp-rules.json"

// TestPGPRules_WriteVectors makes the vector. Its keys are thrown away.
func TestPGPRules_WriteVectors(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/" + pgpRulesVector)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	before, later := now.Add(-time.Hour), now.Add(time.Hour)
	at := func(when time.Time, algorithm packet.PublicKeyAlgorithm) *packet.Config {
		return &packet.Config{Time: func() time.Time { return when }, DefaultHash: crypto.SHA256, Algorithm: algorithm}
	}
	cfg := at(before, packet.PubKeyAlgoEdDSA)
	entity := func(name string, c *packet.Config) *openpgp.Entity {
		t.Helper()
		e, err := openpgp.NewEntity(name, "", "files@acme.example.test", c)
		must(err)
		return e
	}
	payload := []byte("BATCH_ID,AMOUNT\nB001,1234.56\n")
	detached := func(e *openpgp.Entity, c *packet.Config) []byte {
		t.Helper()
		var buf bytes.Buffer
		must(openpgp.DetachSign(&buf, e, bytes.NewReader(payload), c))
		return buf.Bytes()
	}
	message := func(e *openpgp.Entity, c *packet.Config) []byte {
		t.Helper()
		var buf bytes.Buffer
		w, err := openpgp.Sign(nopCloser{&buf}, e, nil, c)
		must(err)
		_, err = w.Write(payload)
		must(err)
		must(w.Close())
		return buf.Bytes()
	}
	bystander := entity("Bystander", cfg)

	v := pgpKeysFile{
		Description: "Rules about OpenPGP keys: revocation for a leaked secret and at a later time, revoked and expired subkeys, short RSA keys, keys and signatures of version 6. Every ring also holds a key that signs nothing. Public keys only.",
		Now:         now.Format(time.RFC3339),
	}
	addRing := func(name, expect string, inline bool, keys func(io.Writer) error, sig []byte) {
		t.Helper()
		var ring bytes.Buffer
		w, err := armor.Encode(&ring, openpgp.PublicKeyType, nil)
		must(err)
		must(keys(w))
		must(bystander.Serialize(w))
		must(w.Close())
		v.Cases = append(v.Cases, pgpKeysCase{
			Name: name, PublicKeyASC: ring.String(), Inline: inline, Expect: expect,
			SignatureBase64: base64.StdEncoding.EncodeToString(sig),
			PayloadBase64:   base64.StdEncoding.EncodeToString(payload),
		})
	}

	add := func(name, expect string, inline bool, e *openpgp.Entity, sig []byte) {
		t.Helper()
		addRing(name, expect, inline, e.Serialize, sig)
	}

	for _, c := range []struct {
		name   string
		reason packet.ReasonForRevocation
		when   time.Time
		expect string
	}{
		{"key_revoked_later", packet.KeySuperseded, later, "valid"},
		{"key_revoked_later_because_its_secret_leaked", packet.KeyCompromised, later, "invalid_signature"},
		{"key_revoked_without_a_reason", packet.NoReason, before, "invalid_signature"},
	} {
		e := entity("Revoked", cfg)
		sig := detached(e, cfg)
		must(e.RevokeKey(c.reason, "", at(c.when, packet.PubKeyAlgoEdDSA)))
		add(c.name, c.expect, false, e, sig)

		e = entity("Revoked subkey", cfg)
		must(e.AddSigningSubkey(cfg))
		sig = detached(e, cfg)
		must(e.RevokeSubkey(&e.Subkeys[len(e.Subkeys)-1], c.reason, "", at(c.when, packet.PubKeyAlgoEdDSA)))
		add("sub"+c.name, c.expect, false, e, sig)
	}

	brief := at(before, packet.PubKeyAlgoEdDSA)
	brief.KeyLifetimeSecs = 1800
	expired := entity("Expired subkey", cfg)
	must(expired.AddSigningSubkey(brief))
	add("subkey_that_expired", "invalid_signature", false, expired, detached(expired, cfg))

	young := entity("Made later", at(now.Add(30*time.Minute), packet.PubKeyAlgoEdDSA))
	add("key_made_later", "invalid_signature", false, young, detached(young, at(later, packet.PubKeyAlgoEdDSA)))

	certifies := entity("Only certifies", cfg)
	sig := detached(certifies, cfg)
	self := certifies.PrimaryIdentity()
	self.SelfSignature.FlagSign = false
	must(self.SelfSignature.SignUserId(self.UserId.Id, certifies.PrimaryKey, certifies.PrivateKey, cfg))
	add("key_that_only_certifies", "untrusted_signer", false, certifies, sig)

	known := entity("Known", cfg)
	must(known.SignIdentity(known.PrimaryIdentity().Name, bystander, cfg))
	add("user_id_that_others_signed_too", "valid", false, known, detached(known, cfg))

	left := entity("Left", cfg)
	sig = detached(left, cfg)
	self = left.PrimaryIdentity()
	gone := &packet.Signature{
		Version: 4, SigType: packet.SigTypeCertificationRevocation, PubKeyAlgo: left.PrimaryKey.PubKeyAlgo,
		Hash: crypto.SHA256, CreationTime: before, IssuerKeyId: &left.PrimaryKey.KeyId, IssuerFingerprint: left.PrimaryKey.Fingerprint,
	}
	must(gone.SignUserId(self.UserId.Id, left.PrimaryKey, left.PrivateKey, cfg))
	self.Signatures = append(self.Signatures, gone)
	add("only_user_id_revoked", "invalid_signature", false, left, sig)

	// Attacks: what somebody else signed does not become this key's.
	victim := entity("Victim", cfg)
	must(victim.AddSigningSubkey(cfg))
	stolen := victim.Subkeys[len(victim.Subkeys)-1]
	stolenSig := detached(victim, cfg)
	thief := entity("Thief", cfg)
	followed := func(e *openpgp.Entity, more ...interface{ Serialize(io.Writer) error }) func(io.Writer) error {
		return func(w io.Writer) error {
			if err := e.Serialize(w); err != nil {
				return err
			}
			for _, p := range more {
				if err := p.Serialize(w); err != nil {
					return err
				}
			}
			return nil
		}
	}
	addRing("subkey_bound_by_another_key", "untrusted_signer", false, followed(thief, stolen.PublicKey, stolen.Sig), stolenSig)
	claim := *stolen.Sig
	claim.IssuerKeyId, claim.IssuerFingerprint = &thief.PrimaryKey.KeyId, thief.PrimaryKey.Fingerprint
	must(claim.SignKey(stolen.PublicKey, thief.PrivateKey, cfg))
	addRing("subkey_claimed_with_a_cross_signature_for_another_key", "untrusted_signer", false, followed(thief, stolen.PublicKey, &claim), stolenSig)

	// The subkey really signed the target; only the target never signed the subkey.
	target := entity("Target", cfg)
	attacker := entity("Attacker", cfg)
	must(attacker.AddSigningSubkey(cfg))
	added := attacker.Subkeys[len(attacker.Subkeys)-1]
	addedSig := detached(attacker, cfg)
	forged := *added.Sig
	forged.IssuerKeyId, forged.IssuerFingerprint = &target.PrimaryKey.KeyId, target.PrimaryKey.Fingerprint
	must(forged.EmbeddedSignature.CrossSignKey(added.PublicKey, target.PrimaryKey, added.PrivateKey, cfg))
	must(forged.SignKey(added.PublicKey, attacker.PrivateKey, cfg))
	addRing("subkey_that_an_attacker_added", "untrusted_signer", false, followed(target, added.PublicKey, &forged), addedSig)

	other := entity("Other", cfg)
	must(other.RevokeKey(packet.NoReason, "", cfg))
	addRing("revocation_of_another_key", "untrusted_signer", false, func(w io.Writer) error {
		if err := target.PrimaryKey.Serialize(w); err != nil {
			return err
		}
		if err := other.Revocations[0].Serialize(w); err != nil {
			return err
		}
		id := target.PrimaryIdentity()
		if err := id.UserId.Serialize(w); err != nil {
			return err
		}
		return id.SelfSignature.Serialize(w)
	}, detached(target, cfg))

	// The packet before the file says SHA-512, and the signature says SHA-256.
	renamed := message(known, cfg)
	if !bytes.HasPrefix(renamed, []byte{0xc4, 0x0d, 0x03, 0x00, 0x08}) {
		t.Fatalf("the message begins with %x", renamed[:5])
	}
	renamed[4] = 0x0a
	add("message_that_names_another_hash", "invalid_signature", true, known, renamed)

	// The main key signs, and the ring says that its subkey is for encryption: as most real keys do.
	usual := entity("Usual key", cfg)
	add("key_with_an_encryption_subkey", "valid", false, usual, detached(usual, cfg))

	for _, bits := range []int{1024, 2048} {
		c := at(before, packet.PubKeyAlgoRSA)
		c.RSABits = bits
		e := entity("RSA", c)
		expect := "valid"
		if bits < 2048 {
			expect = "unsupported_alg"
		}
		add("rsa_"+map[int]string{1024: "1024", 2048: "2048"}[bits], expect, false, e, detached(e, c))
	}

	six := at(before, packet.PubKeyAlgoEd25519)
	six.V6Keys = true
	e := entity("Version 6", six)
	add("version_6_detached", "valid", false, e, detached(e, six))
	add("version_6_message", "valid", true, e, message(e, six))
	changed := detached(e, six)
	changed[len(changed)-1] ^= 1
	add("version_6_changed_signature", "invalid_signature", false, e, changed)
	addRing("version_6_key_that_was_changed", "untrusted_signer", false, func(w io.Writer) error {
		var buf bytes.Buffer
		if err := e.Serialize(&buf); err != nil {
			return err
		}
		// The key packet, then the direct-key signature: its last byte.
		b := buf.Bytes()
		at := 2 + int(b[1])
		b[at+1+int(b[at+1])] ^= 1
		_, err := w.Write(b)
		return err
	}, detached(e, six))
	must(e.AddSigningSubkey(six))
	add("version_6_signing_subkey", "valid", false, e, detached(e, six))

	b, err := json.MarshalIndent(v, "", "  ")
	must(err)
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", filepath.FromSlash(pgpRulesVector))
	must(os.WriteFile(path, append(b, '\n'), 0o644))
	t.Logf("%d cases", len(v.Cases))
}

type nopCloser struct{ io.Writer }

func (nopCloser) Close() error { return nil }
