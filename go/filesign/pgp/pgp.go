// Package pgp verifies OpenPGP (RFC 4880 / 9580) detached (.asc / .sig) and inline signed
// files produced by SAP Integration Suite (CPI/BTP), SFTP partners, and banks.
//
// Trust is always explicit: callers pass pinned ASCII-armored or binary public keys (and
// optionally required primary key fingerprints). Weak hashes (MD5, and SHA-1 unless explicitly
// opted in) are refused.
package pgp

import (
	"bytes"
	"crypto"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/ProtonMail/go-crypto/openpgp"
	"github.com/ProtonMail/go-crypto/openpgp/armor"
	"github.com/ProtonMail/go-crypto/openpgp/clearsign"
	pgperrors "github.com/ProtonMail/go-crypto/openpgp/errors"
	"github.com/ProtonMail/go-crypto/openpgp/packet"
)

const (
	// MaxDetachedBytes bounds detached OpenPGP signature files (.asc / .sig) before parsing.
	MaxDetachedBytes = 256 * 1024
	// DefaultMaxInlineBytes bounds inline OpenPGP signed files when VerifyOptions.MaxInlineBytes is 0 (64 MiB).
	DefaultMaxInlineBytes = 64 * 1024 * 1024
)

// Refusal reasons returned in VerificationError.Reason.
const (
	ReasonMalformed        = "malformed"
	ReasonEnvelopeTooLarge = "envelope_too_large"
	ReasonNoTrustAnchor    = "no_trust_anchor"
	ReasonUntrustedSigner  = "untrusted_signer"
	ReasonInvalidSignature = "invalid_signature"
	ReasonUnsupportedAlg   = "unsupported_alg"
	ReasonPinMismatch      = "pin_mismatch"
)

// VerificationError describes why an OpenPGP signature was refused.
type VerificationError struct {
	Reason string
	Detail string
}

func (e *VerificationError) Error() string {
	if e.Detail == "" {
		return "pgp: " + e.Reason
	}
	return fmt.Sprintf("pgp: %s: %s", e.Reason, e.Detail)
}

func refuse(reason, format string, args ...any) error {
	return &VerificationError{Reason: reason, Detail: fmt.Sprintf(format, args...)}
}

// ReasonOf returns the refusal reason if err is a *VerificationError.
func ReasonOf(err error) string {
	if ve, ok := errors.AsType[*VerificationError](err); ok {
		return ve.Reason
	}
	return ""
}

// VerifyOptions controls pinned OpenPGP public keys and policy.
type VerifyOptions struct {
	// KeyRing holds the trusted OpenPGP public keys (parsed via ParseKeyRing).
	KeyRing openpgp.EntityList
	// AllowedFingerprints optionally pins accepted primary key fingerprints (40-char hex, case-insensitive).
	AllowedFingerprints []string
	// VerifyTime overrides the clock used for signature/key expiry checks.
	VerifyTime time.Time
	// AllowLegacySHA1 permits SHA-1 signatures (off by default).
	AllowLegacySHA1 bool
	// MaxInlineBytes overrides DefaultMaxInlineBytes for inline signed messages.
	MaxInlineBytes int
}

// Verified describes a verified OpenPGP signature.
type Verified struct {
	Fingerprint string
	KeyID       string
	Identities  []string
	Inline      bool
}

// ParseKeyRing parses an ASCII-armored or binary OpenPGP public key ring.
func ParseKeyRing(keyBytes []byte) (openpgp.EntityList, error) {
	trimmed := bytes.TrimSpace(keyBytes)
	if len(trimmed) == 0 {
		return nil, errors.New("pgp: empty public key")
	}
	var (
		el  openpgp.EntityList
		err error
	)
	if bytes.HasPrefix(trimmed, []byte("-----BEGIN PGP PUBLIC KEY BLOCK-----")) {
		el, err = openpgp.ReadArmoredKeyRing(bytes.NewReader(trimmed))
	} else {
		el, err = openpgp.ReadKeyRing(bytes.NewReader(trimmed))
	}
	if err != nil {
		return nil, fmt.Errorf("pgp: parse key ring: %w", err)
	}
	if len(el) == 0 {
		return nil, errors.New("pgp: key ring contains no keys")
	}
	return el, nil
}

// VerifyDetached verifies a detached OpenPGP signature (.asc ASCII-armored or .sig binary)
// against the streaming payload read from payload.
func VerifyDetached(sigBytes []byte, payload io.Reader, opts VerifyOptions) (*Verified, error) {
	if len(opts.KeyRing) == 0 {
		return nil, refuse(ReasonNoTrustAnchor, "caller must configure KeyRing")
	}
	if len(sigBytes) == 0 {
		return nil, refuse(ReasonMalformed, "empty detached signature")
	}
	if len(sigBytes) > MaxDetachedBytes {
		return nil, refuse(ReasonEnvelopeTooLarge, "detached PGP signature is %d bytes (max %d)", len(sigBytes), MaxDetachedBytes)
	}
	if payload == nil {
		return nil, refuse(ReasonMalformed, "nil payload reader")
	}

	cfg := packetConfig(opts)
	trimmed := bytes.TrimSpace(sigBytes)
	var (
		sig    *packet.Signature
		signer *openpgp.Entity
		err    error
	)
	if bytes.HasPrefix(trimmed, []byte("-----BEGIN PGP SIGNATURE-----")) {
		body, armorErr := onlyArmored(trimmed, openpgp.SignatureType)
		if armorErr != nil {
			return nil, armorErr
		}
		sig, signer, err = openpgp.VerifyDetachedSignature(opts.KeyRing, payload, body, cfg)
	} else {
		sig, signer, err = openpgp.VerifyDetachedSignature(opts.KeyRing, payload, bytes.NewReader(sigBytes), cfg)
	}
	if err != nil {
		return nil, classifyPGPError(err)
	}
	if err := checkSignatureHash(sig, opts.AllowLegacySHA1); err != nil {
		return nil, err
	}
	if err := checkSigningKey(signer, sig); err != nil {
		return nil, err
	}
	return buildVerified(signer, false, opts)
}

// VerifyInline verifies an inline OpenPGP signed file (either clearsigned ASCII or binary
// OpenPGP signed message) and returns the verified payload bytes.
func VerifyInline(signedBytes []byte, opts VerifyOptions) (*Verified, []byte, error) {
	if len(opts.KeyRing) == 0 {
		return nil, nil, refuse(ReasonNoTrustAnchor, "caller must configure KeyRing")
	}
	maxBytes := opts.MaxInlineBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxInlineBytes
	}
	if len(signedBytes) == 0 {
		return nil, nil, refuse(ReasonMalformed, "empty inline signed message")
	}
	if len(signedBytes) > maxBytes {
		return nil, nil, refuse(ReasonEnvelopeTooLarge, "inline PGP message is %d bytes (max %d)", len(signedBytes), maxBytes)
	}

	cfg := packetConfig(opts)
	trimmed := bytes.TrimSpace(signedBytes)

	// Clearsigned ASCII message (-----BEGIN PGP SIGNED MESSAGE-----)
	if bytes.HasPrefix(trimmed, []byte("-----BEGIN PGP SIGNED MESSAGE-----")) {
		block, rest := clearsign.Decode(trimmed)
		if block == nil {
			return nil, nil, refuse(ReasonMalformed, "invalid clearsigned PGP message")
		}
		if len(bytes.TrimSpace(rest)) != 0 {
			return nil, nil, refuse(ReasonMalformed, "unsigned trailing data after clearsigned PGP message")
		}
		sig, signer, err := openpgp.VerifyDetachedSignature(opts.KeyRing, bytes.NewReader(block.Bytes), block.ArmoredSignature.Body, cfg)
		if err != nil {
			return nil, nil, classifyPGPError(err)
		}
		if err := checkSignatureHash(sig, opts.AllowLegacySHA1); err != nil {
			return nil, nil, err
		}
		if err := checkSigningKey(signer, sig); err != nil {
			return nil, nil, err
		}
		v, err := buildVerified(signer, true, opts)
		if err != nil {
			return nil, nil, err
		}
		return v, block.Plaintext, nil
	}

	// Binary or ASCII-armored PGP message (-----BEGIN PGP MESSAGE----- or raw packets)
	var bodyReader io.Reader = bytes.NewReader(signedBytes)
	if bytes.HasPrefix(trimmed, []byte("-----BEGIN PGP MESSAGE-----")) {
		body, err := onlyArmored(trimmed, messageType)
		if err != nil {
			return nil, nil, err
		}
		bodyReader = body
	}
	md, err := openpgp.ReadMessage(bodyReader, opts.KeyRing, nil, cfg)
	if err != nil {
		return nil, nil, classifyPGPError(err)
	}
	return finishInlineMessage(md, maxBytes, opts)
}

const minRSABits = 2048

const messageType = "PGP MESSAGE"

// onlyArmored reads one armored block that nothing follows: what stands after it is not signed.
func onlyArmored(trimmed []byte, kind string) (io.Reader, error) {
	end := []byte("-----END " + kind + "-----")
	if i := bytes.Index(trimmed, end); i < 0 || i+len(end) != len(trimmed) {
		return nil, refuse(ReasonMalformed, "the armored %s has no end, or something follows it", kind)
	}
	block, err := armor.Decode(bytes.NewReader(trimmed))
	if err != nil {
		return nil, refuse(ReasonMalformed, "decode armored %s: %v", kind, err)
	}
	if block.Type != kind {
		return nil, refuse(ReasonMalformed, "unexpected PGP armor type %q", block.Type)
	}
	return block.Body, nil
}

func finishInlineMessage(md *openpgp.MessageDetails, maxBytes int, opts VerifyOptions) (*Verified, []byte, error) {
	if !md.IsSigned {
		return nil, nil, refuse(ReasonMalformed, "PGP message is not signed")
	}
	plaintext, err := io.ReadAll(io.LimitReader(md.UnverifiedBody, int64(maxBytes)+1))
	if err != nil {
		return nil, nil, refuse(ReasonMalformed, "read PGP message body: %v", err)
	}
	if len(plaintext) > maxBytes {
		return nil, nil, refuse(ReasonEnvelopeTooLarge, "PGP plaintext exceeds max size")
	}
	if md.SignatureError != nil {
		return nil, nil, classifyPGPError(md.SignatureError)
	}
	if md.SignedBy == nil || md.SignedBy.Entity == nil {
		return nil, nil, refuse(ReasonUntrustedSigner, "PGP signature does not match any key in KeyRing")
	}
	if err := checkSignatureHash(md.Signature, opts.AllowLegacySHA1); err != nil {
		return nil, nil, err
	}
	if err := checkSigningKey(md.SignedBy.Entity, md.Signature); err != nil {
		return nil, nil, err
	}
	v, err := buildVerified(md.SignedBy.Entity, true, opts)
	if err != nil {
		return nil, nil, err
	}
	return v, plaintext, nil
}

func checkSignatureHash(sig *packet.Signature, allowSHA1 bool) error {
	if sig == nil {
		return refuse(ReasonMalformed, "missing PGP signature packet")
	}
	if !isAllowedHash(sig.Hash, allowSHA1) {
		return refuse(ReasonUnsupportedAlg, "weak PGP hash algorithm %s refused", sig.Hash)
	}
	return nil
}

// checkSigningKey refuses short and outdated keys. The library has settings for them, but its
// functions that verify with an EntityList do not read them.
func checkSigningKey(signer *openpgp.Entity, sig *packet.Signature) error {
	if signer == nil || signer.PrimaryKey == nil {
		return refuse(ReasonUntrustedSigner, "nil PGP signer")
	}
	if err := checkKeyStrength(signer.PrimaryKey); err != nil {
		return err
	}
	for i := range signer.Subkeys {
		key := signer.Subkeys[i].PublicKey
		if sig.IssuerKeyId != nil && key.KeyId == *sig.IssuerKeyId {
			if err := checkKeyStrength(key); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkKeyStrength(key *packet.PublicKey) error {
	algo := key.PubKeyAlgo
	if algo == packet.PubKeyAlgoECDSA || algo == packet.PubKeyAlgoEdDSA || algo == packet.PubKeyAlgoEd25519 {
		return nil
	}
	if algo != packet.PubKeyAlgoRSA && algo != packet.PubKeyAlgoRSASignOnly {
		return refuse(ReasonUnsupportedAlg, "PGP key algorithm %d refused", algo)
	}
	bits, err := key.BitLength()
	if err != nil || bits < minRSABits {
		return refuse(ReasonUnsupportedAlg, "RSA key of %d bits refused (min %d)", bits, minRSABits)
	}
	return nil
}

func packetConfig(opts VerifyOptions) *packet.Config {
	maxDecomp := int64(DefaultMaxInlineBytes)
	if opts.MaxInlineBytes > 0 {
		maxDecomp = int64(opts.MaxInlineBytes)
	}
	rejectHashes := map[crypto.Hash]bool{
		crypto.MD5:       true,
		crypto.RIPEMD160: true,
		crypto.SHA224:    true,
	}
	if !opts.AllowLegacySHA1 {
		rejectHashes[crypto.SHA1] = true
	}
	cfg := &packet.Config{
		DefaultHash:                 crypto.SHA256,
		MinRSABits:                  minRSABits,
		RejectHashAlgorithms:        rejectHashes,
		RejectMessageHashAlgorithms: rejectHashes,
		MaxDecompressedMessageSize:  &maxDecomp,
	}
	if !opts.VerifyTime.IsZero() {
		t := opts.VerifyTime
		cfg.Time = func() time.Time { return t }
	}
	return cfg
}

func isAllowedHash(h crypto.Hash, allowSHA1 bool) bool {
	if h == crypto.SHA256 || h == crypto.SHA384 || h == crypto.SHA512 {
		return true
	}
	return h == crypto.SHA1 && allowSHA1
}

func buildVerified(signer *openpgp.Entity, inline bool, opts VerifyOptions) (*Verified, error) {
	if signer == nil || signer.PrimaryKey == nil {
		return nil, refuse(ReasonUntrustedSigner, "nil PGP signer")
	}
	fp := strings.ToLower(hex.EncodeToString(signer.PrimaryKey.Fingerprint))
	if len(opts.AllowedFingerprints) > 0 {
		matched := false
		for _, want := range opts.AllowedFingerprints {
			norm := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(want), " ", ""))
			if norm == fp {
				matched = true
				break
			}
		}
		if !matched {
			return nil, refuse(ReasonPinMismatch, "signer fingerprint %s not in AllowedFingerprints", fp)
		}
	}
	ids := make([]string, 0, len(signer.Identities))
	for name := range signer.Identities {
		ids = append(ids, name)
	}
	return &Verified{
		Fingerprint: fp,
		KeyID:       signer.PrimaryKey.KeyIdString(),
		Identities:  ids,
		Inline:      inline,
	}, nil
}

func classifyPGPError(err error) error {
	if errors.Is(err, pgperrors.ErrUnknownIssuer) {
		return refuse(ReasonUntrustedSigner, "%v", err)
	}
	if errors.Is(err, pgperrors.ErrKeyExpired) {
		return refuse(ReasonInvalidSignature, "%v", err)
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "unknown issuer") || strings.Contains(msg, "unknown entity"):
		return refuse(ReasonUntrustedSigner, "%v", err)
	case strings.Contains(msg, "hash"):
		return refuse(ReasonUnsupportedAlg, "%v", err)
	case strings.Contains(msg, "invalid signature") || strings.Contains(msg, "signature"):
		return refuse(ReasonInvalidSignature, "%v", err)
	default:
		return refuse(ReasonMalformed, "%v", err)
	}
}
