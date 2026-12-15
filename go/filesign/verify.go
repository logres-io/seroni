package filesign

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/json"
	"io"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
)

const maxPayloadJSONDepth = 32

var (
	payloadCanonicalKeys = map[string]struct{}{
		"version":  {},
		"issuer":   {},
		"issuedAt": {},
		"clientId": {},
		"purpose":  {},
		"files":    {},
		"metadata": {},
	}
	fileDigestCanonicalKeys = map[string]struct{}{
		"path":        {},
		"sha256":      {},
		"sha512":      {},
		"sizeBytes":   {},
		"contentType": {},
	}
)

// ParseEnvelope parses and structurally validates an fc-file-sig/v1 JSON envelope without
// verifying signatures yet.
func ParseEnvelope(data []byte) (*Envelope, []byte, error) {
	if len(data) == 0 {
		return nil, nil, refuse(ReasonMalformed, "empty envelope")
	}
	if len(data) > MaxEnvelopeBytes {
		return nil, nil, refuse(ReasonEnvelopeTooLarge, "envelope is %d bytes (max %d)", len(data), MaxEnvelopeBytes)
	}
	var env Envelope
	if err := json.Unmarshal(data, &env); err != nil {
		return nil, nil, refuse(ReasonMalformed, "invalid envelope JSON: %v", err)
	}
	if env.Version != Version {
		return nil, nil, refuse(ReasonUnsupportedVersion, "unsupported version %q", env.Version)
	}
	if env.PayloadCanonical == "" || len(env.Signatures) == 0 {
		return nil, nil, refuse(ReasonMalformed, "missing payloadCanonical or signatures")
	}
	if len(env.Signatures) > MaxSignatures {
		return nil, nil, refuse(ReasonMalformed, "envelope has %d signatures (max %d)", len(env.Signatures), MaxSignatures)
	}
	payloadBytes, err := decodeB64(env.PayloadCanonical)
	if err != nil || len(payloadBytes) == 0 {
		return nil, nil, refuse(ReasonMalformed, "invalid payloadCanonical encoding")
	}
	return &env, payloadBytes, nil
}

// VerifyEnvelope verifies the cryptographic signatures, policy, and payload claims
// (issuer, clientId, purpose, file path validity) of an fc-file-sig/v1 manifest.
func VerifyEnvelope(ctx context.Context, keys KeySource, envelopeBytes []byte, opts VerifyOptions) (*VerifiedManifest, error) {
	if keys == nil {
		return nil, refuse(ReasonKeyUnavailable, "nil key source")
	}
	policy := opts.Policy
	if policy == "" {
		policy = PolicyClassical
	}
	switch policy {
	case PolicyClassical, PolicyHybrid, PolicyPQ:
	default:
		return nil, refuse(ReasonMalformed, "unknown policy %q", policy)
	}

	env, payloadBytes, err := ParseEnvelope(envelopeBytes)
	if err != nil {
		return nil, err
	}

	signingInput := make([]byte, len(domainPrefix)+len(payloadBytes))
	copy(signingInput, domainPrefix)
	copy(signingInput[len(domainPrefix):], payloadBytes)

	verified := make([]VerifiedSignature, 0, len(env.Signatures))
	seenKIDs := make(map[string]struct{}, len(env.Signatures))
	hasClassical := false
	hasPQ := false

	for _, entry := range env.Signatures {
		if !isAllowedAlg(entry.Alg) {
			return nil, refuse(ReasonUnsupportedAlg, "unsupported alg %q", entry.Alg)
		}
		if err := ValidateKID(entry.KID); err != nil {
			return nil, refuse(ReasonMalformed, "invalid kid %q", entry.KID)
		}
		if _, dup := seenKIDs[entry.KID]; dup {
			return nil, refuse(ReasonMalformed, "duplicate signature kid %q", entry.KID)
		}
		seenKIDs[entry.KID] = struct{}{}
		sigBytes, err := decodeB64(entry.Sig)
		if err != nil || len(sigBytes) == 0 {
			return nil, refuse(ReasonMalformed, "invalid signature encoding for kid %q", entry.KID)
		}
		// Enforce exact ML-DSA-65 signature length before key lookup / verify.
		if entry.Alg == AlgMLDSA65 && len(sigBytes) != mldsa65SigBytes {
			return nil, refuse(ReasonInvalidSignature, "ML-DSA-65 signature length %d != %d", len(sigBytes), mldsa65SigBytes)
		}

		pub, err := keys.Key(ctx, entry.KID)
		if err != nil {
			return nil, err
		}
		if pub == nil {
			if opts.StrictAllSignatures {
				return nil, refuse(ReasonUnknownKey, "unknown kid %q", entry.KID)
			}
			continue
		}
		if pub.Alg != entry.Alg {
			return nil, refuse(ReasonKeyAlgMismatch, "kid %q has alg %q, signature claims %q", entry.KID, pub.Alg, entry.Alg)
		}
		if !pub.verifyMessage(signingInput, sigBytes) {
			return nil, refuse(ReasonInvalidSignature, "signature failed for %s/%s", entry.Alg, entry.KID)
		}
		verified = append(verified, VerifiedSignature{Alg: entry.Alg, KID: entry.KID})
		if isClassicalAlg(entry.Alg) {
			hasClassical = true
		} else if entry.Alg == AlgMLDSA65 {
			hasPQ = true
		}
	}

	if len(verified) == 0 {
		return nil, refuse(ReasonUnknownKey, "no signature matched a known trusted key")
	}

	switch policy {
	case PolicyClassical:
		if !hasClassical {
			return nil, refuse(ReasonPolicyNotMet, "classical policy requires a valid EdDSA or RS256 signature")
		}
	case PolicyHybrid:
		if !hasClassical || !hasPQ {
			return nil, refuse(ReasonPolicyNotMet, "hybrid policy requires both a valid classical (EdDSA/RS256) and a valid ML-DSA-65 signature")
		}
	case PolicyPQ:
		if !hasPQ {
			return nil, refuse(ReasonPolicyNotMet, "pq policy requires a valid ML-DSA-65 signature")
		}
	}

	var payload Payload
	if err := unmarshalPayloadStrict(payloadBytes, &payload); err != nil {
		return nil, err
	}
	if payload.Version != Version {
		return nil, refuse(ReasonUnsupportedVersion, "payload version %q != %q", payload.Version, Version)
	}
	if payload.Issuer == "" || payload.IssuedAt.IsZero() || len(payload.Files) == 0 {
		return nil, refuse(ReasonMalformed, "payload missing required issuer, issuedAt, or files")
	}
	if opts.MaxAge > 0 {
		now := opts.Now
		if now.IsZero() {
			now = fw.SystemClock().Now().UTC()
		} else {
			now = now.UTC()
		}
		if now.Sub(payload.IssuedAt) > opts.MaxAge {
			return nil, refuse(ReasonManifestExpired, "manifest issuedAt %s exceeds max age %s", payload.IssuedAt.UTC().Format(time.RFC3339), opts.MaxAge)
		}
	}

	seen := make(map[string]struct{}, len(payload.Files))
	for _, f := range payload.Files {
		if err := ValidatePath(f.Path); err != nil {
			return nil, err
		}
		if _, dup := seen[f.Path]; dup {
			return nil, refuse(ReasonMalformed, "duplicate file path %q in manifest", f.Path)
		}
		seen[f.Path] = struct{}{}
		if f.SizeBytes < 0 {
			return nil, refuse(ReasonMalformed, "negative sizeBytes for %q", f.Path)
		}
		s256, err := decodeB64(f.SHA256)
		if err != nil || len(s256) != sha256.Size {
			return nil, refuse(ReasonMalformed, "invalid sha256 for %q", f.Path)
		}
		s512, err := decodeB64(f.SHA512)
		if err != nil || len(s512) != sha512.Size {
			return nil, refuse(ReasonMalformed, "invalid sha512 for %q", f.Path)
		}
	}

	if opts.ExpectedIssuer != "" && payload.Issuer != opts.ExpectedIssuer {
		return nil, refuse(ReasonIssuerMismatch, "got issuer %q, want %q", payload.Issuer, opts.ExpectedIssuer)
	}
	if opts.ExpectedClientID != "" && payload.ClientID != opts.ExpectedClientID {
		return nil, refuse(ReasonClientMismatch, "got clientId %q, want %q", payload.ClientID, opts.ExpectedClientID)
	}
	if opts.ExpectedPurpose != "" && payload.Purpose != opts.ExpectedPurpose {
		return nil, refuse(ReasonPurposeMismatch, "got purpose %q, want %q", payload.Purpose, opts.ExpectedPurpose)
	}

	return &VerifiedManifest{
		Payload:    payload,
		Signatures: verified,
		Hybrid:     hasClassical && hasPQ,
	}, nil
}

// VerifyFile verifies an fc-file-sig/v1 manifest and streams r to verify the matching file's
// exact size, SHA-256, and SHA-512 digests. If path is empty and the manifest lists exactly one
// file, that single entry is verified.
func VerifyFile(ctx context.Context, keys KeySource, envelopeBytes []byte, path string, r io.Reader, opts VerifyOptions) (*VerifiedManifest, error) {
	vm, err := VerifyEnvelope(ctx, keys, envelopeBytes, opts)
	if err != nil {
		return nil, err
	}
	var target *FileDigest
	if path == "" && len(vm.Payload.Files) == 1 {
		target = &vm.Payload.Files[0]
	} else {
		for i := range vm.Payload.Files {
			if vm.Payload.Files[i].Path == path {
				target = &vm.Payload.Files[i]
				break
			}
		}
	}
	if target == nil {
		return nil, refuse(ReasonFileMissing, "file %q not listed in manifest", path)
	}
	if err := verifyStreamAgainstDigest(r, *target); err != nil {
		return nil, err
	}
	return vm, nil
}

// VerifyFiles verifies a multi-file fc-file-sig/v1 manifest by calling open(path) for every file
// listed in the manifest and streaming each file to verify size, SHA-256, and SHA-512.
func VerifyFiles(ctx context.Context, keys KeySource, envelopeBytes []byte, open func(path string) (io.ReadCloser, error), opts VerifyOptions) (*VerifiedManifest, error) {
	vm, err := VerifyEnvelope(ctx, keys, envelopeBytes, opts)
	if err != nil {
		return nil, err
	}
	for _, fd := range vm.Payload.Files {
		rc, err := open(fd.Path)
		if err != nil {
			return nil, refuse(ReasonFileMissing, "open %q: %v", fd.Path, err)
		}
		verr := verifyStreamAgainstDigest(rc, fd)
		_ = rc.Close()
		if verr != nil {
			return nil, verr
		}
	}
	return vm, nil
}

func verifyStreamAgainstDigest(r io.Reader, want FileDigest) error {
	got256, got512, gotSize, err := HashReader(r)
	if err != nil {
		return err
	}
	if gotSize != want.SizeBytes {
		return refuse(ReasonSizeMismatch, "%s: got %d bytes, want %d", want.Path, gotSize, want.SizeBytes)
	}
	want256, err := decodeB64(want.SHA256)
	if err != nil || len(want256) != sha256.Size {
		return refuse(ReasonMalformed, "%s: invalid sha256", want.Path)
	}
	want512, err := decodeB64(want.SHA512)
	if err != nil || len(want512) != sha512.Size {
		return refuse(ReasonMalformed, "%s: invalid sha512", want.Path)
	}
	if subtle.ConstantTimeCompare(got256, want256) != 1 || subtle.ConstantTimeCompare(got512, want512) != 1 {
		return refuse(ReasonDigestMismatch, "%s: content digest does not match signed manifest", want.Path)
	}
	return nil
}

func unmarshalPayloadStrict(data []byte, dst *Payload) error {
	if err := validatePayloadJSON(data); err != nil {
		return err
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return refuse(ReasonMalformed, "invalid payload JSON: %v", err)
	}
	return nil
}

func validatePayloadJSON(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	tok, err := dec.Token()
	if err != nil {
		return refuse(ReasonMalformed, "invalid payload JSON: %v", err)
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return refuse(ReasonMalformed, "payload JSON must be an object")
	}
	if err := validateJSONObject(dec, 0, payloadCanonicalKeys, true); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return refuse(ReasonMalformed, "trailing data in payload JSON")
	}
	return nil
}

func validateJSONObject(dec *json.Decoder, depth int, canonicalKeys map[string]struct{}, isRoot bool) error {
	if depth > maxPayloadJSONDepth {
		return refuse(ReasonMalformed, "payload JSON nesting depth exceeded")
	}
	seen := make(map[string]struct{})
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return refuse(ReasonMalformed, "invalid payload JSON: %v", err)
		}
		key, ok := tok.(string)
		if !ok {
			return refuse(ReasonMalformed, "expected string key in payload JSON")
		}
		if _, dup := seen[key]; dup {
			return refuse(ReasonMalformed, "duplicate JSON key %q in payload", key)
		}
		seen[key] = struct{}{}

		if canonicalKeys != nil {
			if _, exact := canonicalKeys[key]; !exact {
				for canon := range canonicalKeys {
					if strings.EqualFold(key, canon) {
						return refuse(ReasonMalformed, "non-canonical key casing %q in payload (expected %q)", key, canon)
					}
				}
			}
		}

		var childKeys map[string]struct{}
		if isRoot && key == "files" {
			childKeys = fileDigestCanonicalKeys
		}
		if err := validateJSONValue(dec, depth+1, childKeys); err != nil {
			return err
		}
	}
	tok, err := dec.Token()
	if err != nil {
		return refuse(ReasonMalformed, "invalid payload JSON: %v", err)
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '}' {
		return refuse(ReasonMalformed, "expected closing brace in payload JSON")
	}
	return nil
}

func validateJSONValue(dec *json.Decoder, depth int, arrayElemKeys map[string]struct{}) error {
	if depth > maxPayloadJSONDepth {
		return refuse(ReasonMalformed, "payload JSON nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return refuse(ReasonMalformed, "invalid payload JSON: %v", err)
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		return validateJSONObject(dec, depth, nil, false)
	case '[':
		for dec.More() {
			if arrayElemKeys != nil {
				etok, err := dec.Token()
				if err != nil {
					return refuse(ReasonMalformed, "invalid payload JSON: %v", err)
				}
				edelim, ok := etok.(json.Delim)
				if !ok || edelim != '{' {
					return refuse(ReasonMalformed, "expected object element in payload files array")
				}
				if err := validateJSONObject(dec, depth+1, arrayElemKeys, false); err != nil {
					return err
				}
			} else {
				if err := validateJSONValue(dec, depth+1, nil); err != nil {
					return err
				}
			}
		}
		ctok, err := dec.Token()
		if err != nil {
			return refuse(ReasonMalformed, "invalid payload JSON: %v", err)
		}
		if cdelim, ok := ctok.(json.Delim); !ok || cdelim != ']' {
			return refuse(ReasonMalformed, "expected closing bracket in payload JSON")
		}
		return nil
	default:
		return refuse(ReasonMalformed, "unexpected JSON delimiter %q in payload", delim)
	}
}
