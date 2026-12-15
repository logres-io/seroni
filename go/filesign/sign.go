package filesign

import (
	"crypto/sha256"
	"crypto/sha512"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"

	"seroni.logres.io/go/fw"
)

// FileInput describes one streaming file to hash and sign.
type FileInput struct {
	Path        string
	ContentType string
	Reader      io.Reader
}

// HashReader streams r in a single pass and returns its SHA-256, SHA-512, and exact byte count.
func HashReader(r io.Reader) (sum256, sum512 []byte, size int64, err error) {
	if r == nil {
		return nil, nil, 0, errors.New("filesign: nil reader")
	}
	h256 := sha256.New()
	h512 := sha512.New()
	n, err := io.Copy(io.MultiWriter(h256, h512), r)
	if err != nil {
		return nil, nil, 0, fmt.Errorf("filesign: hash stream: %w", err)
	}
	return h256.Sum(nil), h512.Sum(nil), n, nil
}

// DigestReader hashes a single file stream into a FileDigest.
func DigestReader(path, contentType string, r io.Reader) (FileDigest, error) {
	if err := ValidatePath(path); err != nil {
		return FileDigest{}, err
	}
	s256, s512, n, err := HashReader(r)
	if err != nil {
		return FileDigest{}, err
	}
	return FileDigest{
		Path:        path,
		SHA256:      encodeB64(s256),
		SHA512:      encodeB64(s512),
		SizeBytes:   n,
		ContentType: contentType,
	}, nil
}

// SignFile hashes a single streaming file and produces an fc-file-sig/v1 Envelope signed
// by every key in signers (e.g. one classical key by default, or classical + ML-DSA-65 for hybrid).
func SignFile(signers []*SigningKey, path, contentType string, r io.Reader, opts SignOptions) (*Envelope, []byte, error) {
	fd, err := DigestReader(path, contentType, r)
	if err != nil {
		return nil, nil, err
	}
	return SignDigests(signers, []FileDigest{fd}, opts)
}

// SignFiles hashes one or more streaming files and produces a multi-file fc-file-sig/v1 Envelope.
func SignFiles(signers []*SigningKey, files []FileInput, opts SignOptions) (*Envelope, []byte, error) {
	if len(files) == 0 {
		return nil, nil, errors.New("filesign: at least one file is required")
	}
	digests := make([]FileDigest, 0, len(files))
	seen := make(map[string]struct{}, len(files))
	for _, f := range files {
		if err := ValidatePath(f.Path); err != nil {
			return nil, nil, err
		}
		if _, dup := seen[f.Path]; dup {
			return nil, nil, fmt.Errorf("filesign: duplicate path %q", f.Path)
		}
		seen[f.Path] = struct{}{}
		fd, err := DigestReader(f.Path, f.ContentType, f.Reader)
		if err != nil {
			return nil, nil, err
		}
		digests = append(digests, fd)
	}
	return SignDigests(signers, digests, opts)
}

// SignDigests signs pre-computed FileDigests with every key in signers and returns both the
// structured Envelope and its serialized JSON bytes.
func SignDigests(signers []*SigningKey, digests []FileDigest, opts SignOptions) (*Envelope, []byte, error) {
	if len(signers) == 0 {
		return nil, nil, errors.New("filesign: at least one signing key is required")
	}
	if len(digests) == 0 {
		return nil, nil, errors.New("filesign: at least one file digest is required")
	}
	if opts.Issuer == "" {
		return nil, nil, errors.New("filesign: issuer is required")
	}
	seen := make(map[string]struct{}, len(digests))
	for _, d := range digests {
		if err := ValidatePath(d.Path); err != nil {
			return nil, nil, err
		}
		if _, dup := seen[d.Path]; dup {
			return nil, nil, fmt.Errorf("filesign: duplicate path %q", d.Path)
		}
		seen[d.Path] = struct{}{}
	}

	issuedAt := opts.IssuedAt
	if issuedAt.IsZero() {
		issuedAt = fw.SystemClock().Now().UTC()
	} else {
		issuedAt = issuedAt.UTC()
	}

	var meta map[string]string
	if len(opts.Metadata) > 0 {
		meta = maps.Clone(opts.Metadata)
	}

	payload := Payload{
		Version:  Version,
		Issuer:   opts.Issuer,
		IssuedAt: issuedAt,
		ClientID: opts.ClientID,
		Purpose:  opts.Purpose,
		Files:    digests,
		Metadata: meta,
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, nil, fmt.Errorf("filesign: marshal payload: %w", err)
	}

	signingInput := make([]byte, len(domainPrefix)+len(payloadBytes))
	copy(signingInput, domainPrefix)
	copy(signingInput[len(domainPrefix):], payloadBytes)

	sigs := make([]SignatureEntry, 0, len(signers))
	for _, k := range signers {
		if k == nil {
			return nil, nil, errors.New("filesign: nil signing key")
		}
		rawSig, err := k.signMessage(signingInput)
		if err != nil {
			return nil, nil, fmt.Errorf("filesign: sign with %s/%s: %w", k.Alg, k.KID, err)
		}
		sigs = append(sigs, SignatureEntry{
			Alg: k.Alg,
			KID: k.KID,
			Sig: encodeB64(rawSig),
		})
	}

	env := &Envelope{
		Version:          Version,
		PayloadCanonical: encodeB64(payloadBytes),
		Signatures:       sigs,
	}
	envBytes, err := json.Marshal(env)
	if err != nil {
		return nil, nil, fmt.Errorf("filesign: marshal envelope: %w", err)
	}
	if len(envBytes) > MaxEnvelopeBytes {
		return nil, nil, refuse(ReasonEnvelopeTooLarge, "envelope is %d bytes (max %d)", len(envBytes), MaxEnvelopeBytes)
	}
	return env, envBytes, nil
}
