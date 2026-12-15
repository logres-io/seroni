package pgp_test

import (
	"bytes"
	"crypto"
	_ "crypto/sha1"
	_ "crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ProtonMail/go-crypto/openpgp"
	"github.com/ProtonMail/go-crypto/openpgp/armor"
	"github.com/ProtonMail/go-crypto/openpgp/clearsign"
	"github.com/ProtonMail/go-crypto/openpgp/packet"

	"seroni.logres.io/go/filesign/pgp"
	"seroni.logres.io/go/internal/conformance"
)

type pgpVector struct {
	Description  string    `json:"description"`
	Now          string    `json:"now"`
	PublicKeyASC string    `json:"publicKeyAsc"`
	Fingerprint  string    `json:"fingerprint"`
	Cases        []pgpCase `json:"cases"`
}

type pgpCase struct {
	Name            string `json:"name"`
	Inline          bool   `json:"inline"`
	PinFingerprint  string `json:"pinFingerprint,omitempty"`
	SignatureBase64 string `json:"signatureBase64"`
	PayloadBase64   string `json:"payloadBase64,omitempty"`
	Expect          string `json:"expect"`
}

func TestConformanceVectors_PGP(t *testing.T) {
	t.Parallel()
	raw := conformance.ReadFile(t, "filesign/pgp.json")
	var v pgpVector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	now, err := time.Parse(time.RFC3339, v.Now)
	if err != nil {
		t.Fatal(err)
	}
	kr, err := pgp.ParseKeyRing([]byte(v.PublicKeyASC))
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			sigBytes, err := base64.StdEncoding.DecodeString(c.SignatureBase64)
			if err != nil {
				t.Fatal(err)
			}
			opts := pgp.VerifyOptions{
				KeyRing:    kr,
				VerifyTime: now,
			}
			if c.PinFingerprint != "" {
				opts.AllowedFingerprints = []string{c.PinFingerprint}
			}

			var verifyErr error
			if c.Inline {
				_, gotPayload, err := pgp.VerifyInline(sigBytes, opts)
				verifyErr = err
				if err == nil && c.PayloadBase64 != "" {
					wantPayload, _ := base64.StdEncoding.DecodeString(c.PayloadBase64)
					if !bytes.Equal(bytes.TrimSpace(gotPayload), bytes.TrimSpace(wantPayload)) {
						t.Fatalf("inline payload mismatch: got %q want %q", gotPayload, wantPayload)
					}
				}
			} else {
				payload, err := base64.StdEncoding.DecodeString(c.PayloadBase64)
				if err != nil {
					t.Fatal(err)
				}
				_, verifyErr = pgp.VerifyDetached(sigBytes, bytes.NewReader(payload), opts)
			}

			got := "valid"
			if verifyErr != nil {
				got = pgp.ReasonOf(verifyErr)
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

func TestPGP_WriteVectors(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/filesign/pgp.json")
	}
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	cfg := &packet.Config{
		Time:        func() time.Time { return now },
		DefaultHash: crypto.SHA256,
		Algorithm:   packet.PubKeyAlgoEdDSA,
	}
	partner, err := openpgp.NewEntity("Partner SAP CPI", "Batch signing", "sap-cpi@partner.example.test", cfg)
	if err != nil {
		t.Fatal(err)
	}
	rogue, err := openpgp.NewEntity("Rogue", "", "rogue@evil.example.test", cfg)
	if err != nil {
		t.Fatal(err)
	}

	var pubBuf bytes.Buffer
	aw, err := armor.Encode(&pubBuf, openpgp.PublicKeyType, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := partner.Serialize(aw); err != nil {
		t.Fatal(err)
	}
	if err := aw.Close(); err != nil {
		t.Fatal(err)
	}

	payload := []byte("BATCH_ID,AMOUNT\nB001,1234.56\n")
	payB64 := base64.StdEncoding.EncodeToString(payload)
	tamperedB64 := base64.StdEncoding.EncodeToString([]byte("BATCH_ID,AMOUNT\nB001,9999.99\n"))

	var ascSig bytes.Buffer
	if err := openpgp.ArmoredDetachSign(&ascSig, partner, bytes.NewReader(payload), cfg); err != nil {
		t.Fatal(err)
	}
	var binSig bytes.Buffer
	if err := openpgp.DetachSign(&binSig, partner, bytes.NewReader(payload), cfg); err != nil {
		t.Fatal(err)
	}
	var rogueSig bytes.Buffer
	if err := openpgp.ArmoredDetachSign(&rogueSig, rogue, bytes.NewReader(payload), cfg); err != nil {
		t.Fatal(err)
	}

	var clearBuf bytes.Buffer
	cw, err := clearsign.Encode(&clearBuf, partner.PrivateKey, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cw.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := cw.Close(); err != nil {
		t.Fatal(err)
	}
	clearWithTrailing := append(append([]byte{}, clearBuf.Bytes()...), []byte("\nUNSIGNED TRAILING GARBAGE\n")...)

	fp := strings.ToLower(hex.EncodeToString(partner.PrimaryKey.Fingerprint))
	pv := pgpVector{
		Description:  "Shared OpenPGP (RFC 4880/9580) conformance vectors for detached (.asc/.sig) and clearsigned inline files. Public key only.",
		Now:          now.Format(time.RFC3339),
		PublicKeyASC: pubBuf.String(),
		Fingerprint:  fp,
		Cases: []pgpCase{
			{Name: "valid_detached_armored", PinFingerprint: fp, SignatureBase64: base64.StdEncoding.EncodeToString(ascSig.Bytes()), PayloadBase64: payB64, Expect: "valid"},
			{Name: "valid_detached_binary", SignatureBase64: base64.StdEncoding.EncodeToString(binSig.Bytes()), PayloadBase64: payB64, Expect: "valid"},
			{Name: "valid_inline_clearsigned", Inline: true, SignatureBase64: base64.StdEncoding.EncodeToString(clearBuf.Bytes()), PayloadBase64: payB64, Expect: "valid"},
			{Name: "tampered_payload", SignatureBase64: base64.StdEncoding.EncodeToString(ascSig.Bytes()), PayloadBase64: tamperedB64, Expect: "invalid_signature"},
			{Name: "untrusted_rogue_signer", SignatureBase64: base64.StdEncoding.EncodeToString(rogueSig.Bytes()), PayloadBase64: payB64, Expect: "untrusted_signer"},
			{Name: "pin_fingerprint_mismatch", PinFingerprint: "0000000000000000000000000000000000000000", SignatureBase64: base64.StdEncoding.EncodeToString(ascSig.Bytes()), PayloadBase64: payB64, Expect: "pin_mismatch"},
			{Name: "clearsigned_unsigned_trailing_garbage", Inline: true, SignatureBase64: base64.StdEncoding.EncodeToString(clearWithTrailing), Expect: "malformed"},
		},
	}

	dir := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", "filesign")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	b, err := json.MarshalIndent(pv, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pgp.json"), append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestPGP_HashPolicyEnforcedAcrossAllPaths(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	keyCfg := &packet.Config{
		Algorithm:   packet.PubKeyAlgoRSA,
		RSABits:     2048,
		DefaultHash: crypto.SHA256,
		Time:        func() time.Time { return now },
	}
	entity, err := openpgp.NewEntity("Partner", "Test", "partner@example.test", keyCfg)
	if err != nil {
		t.Fatalf("NewEntity: %v", err)
	}
	kr := openpgp.EntityList{entity}
	payload := []byte("invoice,100.00")

	// Craft real OpenPGP signatures using an explicit hash (bypassing high-level signers that upgrade weak hashes).
	deterministic := false
	signPacket := func(h crypto.Hash, sigType packet.SignatureType, msg []byte) *packet.Signature {
		sig := &packet.Signature{
			Version:           4,
			SigType:           sigType,
			PubKeyAlgo:        entity.PrivateKey.PubKeyAlgo,
			Hash:              h,
			CreationTime:      now,
			IssuerKeyId:       &entity.PrimaryKey.KeyId,
			IssuerFingerprint: entity.PrimaryKey.Fingerprint,
		}
		hasher := h.New()
		_, _ = hasher.Write(msg)
		signCfg := &packet.Config{
			Time:                                  func() time.Time { return now },
			NonDeterministicSignaturesViaNotation: &deterministic,
		}
		if err := sig.Sign(hasher, entity.PrivateKey, signCfg); err != nil {
			t.Fatalf("sig.Sign(%v): %v", h, err)
		}
		return sig
	}
	makeDetachedBinary := func(h crypto.Hash) []byte {
		var buf bytes.Buffer
		if err := signPacket(h, packet.SigTypeBinary, payload).Serialize(&buf); err != nil {
			t.Fatalf("Serialize(%v): %v", h, err)
		}
		return buf.Bytes()
	}
	makeDetachedArmored := func(h crypto.Hash) []byte {
		var buf bytes.Buffer
		aw, err := armor.Encode(&buf, openpgp.SignatureType, nil)
		if err != nil {
			t.Fatalf("armor.Encode: %v", err)
		}
		if err := signPacket(h, packet.SigTypeBinary, payload).Serialize(aw); err != nil {
			t.Fatalf("Serialize(%v): %v", h, err)
		}
		if err := aw.Close(); err != nil {
			t.Fatalf("armor close: %v", err)
		}
		return buf.Bytes()
	}
	hashHeaderName := func(h crypto.Hash) string {
		//exhaustive:ignore
		switch h {
		case crypto.MD5:
			return "MD5"
		case crypto.SHA1:
			return "SHA1"
		case crypto.SHA224:
			return "SHA224"
		case crypto.SHA256:
			return "SHA256"
		default:
			return h.String()
		}
	}
	makeClearsigned := func(h crypto.Hash) []byte {
		var sigBuf bytes.Buffer
		aw, err := armor.Encode(&sigBuf, openpgp.SignatureType, nil)
		if err != nil {
			t.Fatalf("armor.Encode: %v", err)
		}
		if err := signPacket(h, packet.SigTypeText, payload).Serialize(aw); err != nil {
			t.Fatalf("Serialize(%v): %v", h, err)
		}
		if err := aw.Close(); err != nil {
			t.Fatalf("armor close: %v", err)
		}
		var out bytes.Buffer
		out.WriteString("-----BEGIN PGP SIGNED MESSAGE-----\nHash: " + hashHeaderName(h) + "\n\n")
		out.Write(payload)
		out.WriteByte('\n')
		out.Write(sigBuf.Bytes())
		out.WriteByte('\n')
		return out.Bytes()
	}
	makeBinaryInline := func(h crypto.Hash) []byte {
		var buf bytes.Buffer
		ops := &packet.OnePassSignature{
			Version:    3,
			SigType:    packet.SigTypeBinary,
			Hash:       h,
			PubKeyAlgo: entity.PrivateKey.PubKeyAlgo,
			KeyId:      entity.PrimaryKey.KeyId,
			IsLast:     true,
		}
		if err := ops.Serialize(&buf); err != nil {
			t.Fatalf("ops.Serialize: %v", err)
		}
		lit, err := packet.SerializeLiteral(nopWriteCloser{&buf}, true, "data.csv", uint32(now.Unix()))
		if err != nil {
			t.Fatalf("SerializeLiteral: %v", err)
		}
		if _, err := lit.Write(payload); err != nil {
			t.Fatalf("lit.Write: %v", err)
		}
		if err := lit.Close(); err != nil {
			t.Fatalf("lit.Close: %v", err)
		}
		if err := signPacket(h, packet.SigTypeBinary, payload).Serialize(&buf); err != nil {
			t.Fatalf("sig.Serialize: %v", err)
		}
		return buf.Bytes()
	}

	// Weak hash (SHA-224) is always refused across detached (armored & binary), clearsign, and binary inline.
	for _, weakHash := range []crypto.Hash{crypto.SHA224} {
		opts := pgp.VerifyOptions{KeyRing: kr, VerifyTime: now, AllowLegacySHA1: true}
		if _, err := pgp.VerifyDetached(makeDetachedArmored(weakHash), bytes.NewReader(payload), opts); pgp.ReasonOf(err) != pgp.ReasonUnsupportedAlg {
			t.Errorf("detached armored %v: got err=%v (reason=%q), want %q", weakHash, err, pgp.ReasonOf(err), pgp.ReasonUnsupportedAlg)
		}
		if _, err := pgp.VerifyDetached(makeDetachedBinary(weakHash), bytes.NewReader(payload), opts); pgp.ReasonOf(err) != pgp.ReasonUnsupportedAlg {
			t.Errorf("detached binary %v: got err=%v (reason=%q), want %q", weakHash, err, pgp.ReasonOf(err), pgp.ReasonUnsupportedAlg)
		}
		if _, _, err := pgp.VerifyInline(makeClearsigned(weakHash), opts); pgp.ReasonOf(err) != pgp.ReasonUnsupportedAlg {
			t.Errorf("clearsigned %v: got err=%v (reason=%q), want %q", weakHash, err, pgp.ReasonOf(err), pgp.ReasonUnsupportedAlg)
		}
		if _, _, err := pgp.VerifyInline(makeBinaryInline(weakHash), opts); pgp.ReasonOf(err) != pgp.ReasonUnsupportedAlg {
			t.Errorf("binary inline %v: got err=%v (reason=%q), want %q", weakHash, err, pgp.ReasonOf(err), pgp.ReasonUnsupportedAlg)
		}
	}

	// SHA-1 is refused by default across all paths, and allowed only when AllowLegacySHA1 is true.
	strictOpts := pgp.VerifyOptions{KeyRing: kr, VerifyTime: now, AllowLegacySHA1: false}
	legacyOpts := pgp.VerifyOptions{KeyRing: kr, VerifyTime: now, AllowLegacySHA1: true}

	sha1Armored := makeDetachedArmored(crypto.SHA1)
	if _, err := pgp.VerifyDetached(sha1Armored, bytes.NewReader(payload), strictOpts); pgp.ReasonOf(err) != pgp.ReasonUnsupportedAlg {
		t.Errorf("detached armored SHA1 strict: got err=%v (reason=%q), want %q", err, pgp.ReasonOf(err), pgp.ReasonUnsupportedAlg)
	}
	if _, err := pgp.VerifyDetached(sha1Armored, bytes.NewReader(payload), legacyOpts); err != nil {
		t.Errorf("detached armored SHA1 legacy: unexpected err=%v", err)
	}

	sha1Clear := makeClearsigned(crypto.SHA1)
	if _, _, err := pgp.VerifyInline(sha1Clear, strictOpts); pgp.ReasonOf(err) != pgp.ReasonUnsupportedAlg {
		t.Errorf("clearsigned SHA1 strict: got err=%v (reason=%q), want %q", err, pgp.ReasonOf(err), pgp.ReasonUnsupportedAlg)
	}
	if _, _, err := pgp.VerifyInline(sha1Clear, legacyOpts); err != nil {
		t.Errorf("clearsigned SHA1 legacy: unexpected err=%v", err)
	}

	sha1Binary := makeBinaryInline(crypto.SHA1)
	if _, _, err := pgp.VerifyInline(sha1Binary, strictOpts); pgp.ReasonOf(err) != pgp.ReasonUnsupportedAlg {
		t.Errorf("binary inline SHA1 strict: got err=%v (reason=%q), want %q", err, pgp.ReasonOf(err), pgp.ReasonUnsupportedAlg)
	}
	if _, _, err := pgp.VerifyInline(sha1Binary, legacyOpts); err != nil {
		t.Errorf("binary inline SHA1 legacy: unexpected err=%v", err)
	}

	// SHA-256 passes under strict policy across all paths.
	if _, err := pgp.VerifyDetached(makeDetachedArmored(crypto.SHA256), bytes.NewReader(payload), strictOpts); err != nil {
		t.Errorf("detached armored SHA256: %v", err)
	}
	if _, _, err := pgp.VerifyInline(makeClearsigned(crypto.SHA256), strictOpts); err != nil {
		t.Errorf("clearsigned SHA256: %v", err)
	}
	if _, _, err := pgp.VerifyInline(makeBinaryInline(crypto.SHA256), strictOpts); err != nil {
		t.Errorf("binary inline SHA256: %v", err)
	}
}

type nopWriteCloser struct{ *bytes.Buffer }

func (nopWriteCloser) Close() error { return nil }
