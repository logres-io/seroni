// Package cms verifies RFC 5652 CMS / PKCS#7 SignedData envelopes produced by SAP SSF /
// STRUST (SSF_KRN_SIGN, SSF_KRN_SIGN_BY_AS), OpenSSL `openssl cms -sign`, and enterprise
// gateways, using only the Go standard library (zero external dependencies).
//
// Both detached (.p7s/.sig + payload stream) and attached/encapsulated (.p7m) signatures are
// supported in raw DER/BER, PEM, or bare Base64 DER encoding. Trust is always explicit: callers
// must provide PinnedCerts (e.g. SAP STRUST self-signed PSE certificates) and/or an explicit
// Roots CA pool. OS system root certificates are never used.
package cms

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha1" //nolint:gosec // legacy SHA-1 supported only when AllowLegacySHA1 is explicitly enabled
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"hash"
	"io"
	"math/big"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
)

const (
	// MaxDetachedBytes bounds detached .p7s/.sig envelopes before decoding (512 KiB).
	MaxDetachedBytes = 512 * 1024
	// DefaultMaxAttachedBytes bounds attached .p7m envelopes when VerifyOptions.MaxAttachedBytes is 0 (64 MiB).
	DefaultMaxAttachedBytes = 64 * 1024 * 1024
	minRSABits              = 2048
	minECDSABits            = 256
)

var (
	oidSignedData      = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 2}
	oidContentType     = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 3}
	oidMessageDigest   = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 4}
	oidSigningTime     = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 5}
	oidSHA1            = asn1.ObjectIdentifier{1, 3, 14, 3, 2, 26}
	oidSHA256          = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 2, 1}
	oidSHA384          = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 2, 2}
	oidSHA512          = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 2, 3}
	oidRSAEncryption   = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 1}
	oidSHA1WithRSA     = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 5}
	oidMGF1            = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 8}
	oidRSASSAPSS       = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 10}
	oidSHA256WithRSA   = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 11}
	oidSHA384WithRSA   = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 12}
	oidSHA512WithRSA   = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 13}
	oidECPublicKey     = asn1.ObjectIdentifier{1, 2, 840, 10045, 2, 1}
	oidECDSAWithSHA1   = asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 1}
	oidECDSAWithSHA256 = asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 2}
	oidECDSAWithSHA384 = asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 3}
	oidECDSAWithSHA512 = asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 4}
)

// Refusal reasons returned in VerificationError.Reason.
const (
	ReasonMalformed         = "malformed"
	ReasonEnvelopeTooLarge  = "envelope_too_large"
	ReasonNoTrustAnchor     = "no_trust_anchor"
	ReasonUntrustedSigner   = "untrusted_signer"
	ReasonCertExpired       = "cert_expired"
	ReasonUnsupportedAlg    = "unsupported_alg"
	ReasonDigestMismatch    = "digest_mismatch"
	ReasonInvalidSignature  = "invalid_signature"
	ReasonMissingContent    = "missing_content"
	ReasonUnexpectedContent = "unexpected_content"
	ReasonSignerNotFound    = "signer_not_found"
	ReasonPinMismatch       = "pin_mismatch"
)

// VerificationError describes why a CMS / PKCS#7 signature was refused.
type VerificationError struct {
	Reason string
	Detail string
}

func (e *VerificationError) Error() string {
	if e.Detail == "" {
		return "cms: " + e.Reason
	}
	return fmt.Sprintf("cms: %s: %s", e.Reason, e.Detail)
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

// VerifyOptions controls trust anchors, validity time, and algorithm policy for CMS verification.
type VerifyOptions struct {
	// PinnedCerts lists trusted leaf X.509 certificates (e.g. SAP STRUST self-signed PSE certs).
	// Exact certificate DER equality is checked; validity dates and key strength are still enforced.
	PinnedCerts []*x509.Certificate
	// Roots is an explicit partner CA pool (never OS system roots).
	Roots *x509.CertPool
	// Intermediates holds optional extra intermediate CA certificates.
	Intermediates *x509.CertPool
	// AllowedCertSHA256 optionally pins accepted leaf certificate SHA-256 hex fingerprints (lowercase).
	AllowedCertSHA256 []string
	// VerifyTime overrides the time used for certificate validity checks (defaults to time.Now()).
	VerifyTime time.Time
	// UseSigningTime checks certificate validity against the authenticated signingTime attribute
	// when VerifyTime is zero (useful for verifying historical archives).
	//
	// SECURITY WARNING: The CMS signingTime attribute is self-asserted by the signer without an
	// RFC 3161 Time-Stamp Authority (TSA) counter-signature. An attacker who compromises a
	// previously valid (now expired) private key can backdate signingTime into the certificate's
	// historical validity window. Only enable UseSigningTime for trusted historical archives or
	// when an independent trusted timestamp is also verified.
	UseSigningTime bool
	// AllowLegacySHA1 permits SHA-1 digests for legacy SAP ECC systems that cannot use SHA-256.
	// Off by default.
	AllowLegacySHA1 bool
	// MaxAttachedBytes overrides DefaultMaxAttachedBytes for attached .p7m envelopes.
	MaxAttachedBytes int
}

// Verified describes a verified CMS / PKCS#7 signature.
type Verified struct {
	Signer         *x509.Certificate
	CertSHA256     string
	DigestAlg      string
	SignatureAlg   string
	SigningTime    *time.Time
	ContentTypeOID string
	Attached       bool
}

// ParseCertificatesPEM parses one or more PEM-encoded X.509 certificates.
func ParseCertificatesPEM(pemBytes []byte) ([]*x509.Certificate, error) {
	var certs []*x509.Certificate
	rest := pemBytes
	for len(rest) > 0 {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		c, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("cms: parse X.509 certificate: %w", err)
		}
		certs = append(certs, c)
	}
	if len(certs) == 0 {
		return nil, errors.New("cms: no CERTIFICATE PEM block found")
	}
	return certs, nil
}

// VerifyDetached verifies a detached CMS / PKCS#7 signature (.p7s / .sig in DER, PEM, or bare
// Base64 DER) against the streaming payload read from r.
func VerifyDetached(sigInput []byte, payload io.Reader, opts VerifyOptions) (*Verified, error) {
	if len(sigInput) == 0 {
		return nil, refuse(ReasonMalformed, "empty signature")
	}
	if len(sigInput) > MaxDetachedBytes {
		return nil, refuse(ReasonEnvelopeTooLarge, "detached CMS signature is %d bytes (max %d)", len(sigInput), MaxDetachedBytes)
	}
	if payload == nil {
		return nil, refuse(ReasonMalformed, "nil payload reader")
	}
	sd, err := decodeSignedData(sigInput)
	if err != nil {
		return nil, err
	}
	if len(sd.EncapContentInfo.EContent.Bytes) > 0 {
		return nil, refuse(ReasonUnexpectedContent, "CMS envelope carries embedded content; use VerifyAttached")
	}
	return verifySignedData(sd, payload, false, opts)
}

// VerifyAttached verifies an attached/encapsulated CMS / PKCS#7 envelope (.p7m in DER, PEM,
// or bare Base64 DER) and returns the verified metadata alongside the extracted payload bytes.
func VerifyAttached(p7mInput []byte, opts VerifyOptions) (*Verified, []byte, error) {
	maxBytes := opts.MaxAttachedBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxAttachedBytes
	}
	if len(p7mInput) == 0 {
		return nil, nil, refuse(ReasonMalformed, "empty CMS envelope")
	}
	if len(p7mInput) > maxBytes {
		return nil, nil, refuse(ReasonEnvelopeTooLarge, "attached CMS envelope is %d bytes (max %d)", len(p7mInput), maxBytes)
	}
	sd, err := decodeSignedData(p7mInput)
	if err != nil {
		return nil, nil, err
	}
	content, err := extractEncapsulatedContent(sd.EncapContentInfo.EContent)
	if err != nil {
		return nil, nil, err
	}
	v, err := verifySignedData(sd, bytes.NewReader(content), true, opts)
	if err != nil {
		return nil, nil, err
	}
	return v, content, nil
}

// ASN.1 structures per RFC 5652.
type contentInfo struct {
	ContentType asn1.ObjectIdentifier
	Content     asn1.RawValue `asn1:"explicit,optional,tag:0"`
}

type signedData struct {
	Version          int
	DigestAlgorithms []pkix.AlgorithmIdentifier `asn1:"set"`
	EncapContentInfo encapContentInfo
	Certificates     asn1.RawValue `asn1:"optional,tag:0"`
	CRLs             asn1.RawValue `asn1:"optional,tag:1"`
	SignerInfos      []signerInfo  `asn1:"set"`
}

type encapContentInfo struct {
	EContentType asn1.ObjectIdentifier
	EContent     asn1.RawValue `asn1:"explicit,optional,tag:0"`
}

type issuerAndSerial struct {
	Issuer       asn1.RawValue
	SerialNumber *big.Int
}

type signerInfo struct {
	Version            int
	SID                asn1.RawValue
	DigestAlgorithm    pkix.AlgorithmIdentifier
	SignedAttrs        asn1.RawValue `asn1:"optional,tag:0"`
	SignatureAlgorithm pkix.AlgorithmIdentifier
	Signature          []byte
	UnsignedAttrs      asn1.RawValue `asn1:"optional,tag:1"`
}

type attribute struct {
	Type   asn1.ObjectIdentifier
	Values asn1.RawValue `asn1:"set"`
}

type pssParameters struct {
	HashAlgorithm    pkix.AlgorithmIdentifier `asn1:"optional,explicit,tag:0"`
	MaskGenAlgorithm pkix.AlgorithmIdentifier `asn1:"optional,explicit,tag:1"`
	SaltLength       int                      `asn1:"optional,explicit,tag:2,default:20"`
	TrailerField     int                      `asn1:"optional,explicit,tag:3,default:1"`
}

func decodeEnvelopeBytes(in []byte) ([]byte, error) {
	if len(in) == 0 {
		return nil, refuse(ReasonMalformed, "empty CMS input")
	}
	// 1. Raw DER / BER SEQUENCE (0x30): check before TrimSpace because binary DER
	// (e.g. a trailing signature byte) can legitimately end in ASCII/UTF-8 whitespace
	// bytes such as 0x0a, 0x20, or 0xa0.
	if in[0] == 0x30 {
		return in, nil
	}
	trimmed := bytes.TrimSpace(in)
	if len(trimmed) == 0 {
		return nil, refuse(ReasonMalformed, "empty CMS input")
	}
	// 2. PEM (-----BEGIN PKCS7----- or -----BEGIN CMS-----)
	if bytes.HasPrefix(trimmed, []byte("-----BEGIN ")) {
		block, _ := pem.Decode(trimmed)
		if block == nil {
			return nil, refuse(ReasonMalformed, "invalid PEM block")
		}
		return block.Bytes, nil
	}
	// 3. Bare Base64 DER (SAP ABAP SSF_KRN_SIGN output without PEM headers)
	compact := make([]byte, 0, len(trimmed))
	for _, b := range trimmed {
		if b == '\r' || b == '\n' || b == ' ' || b == '\t' {
			continue
		}
		compact = append(compact, b)
	}
	decoded, err := base64.StdEncoding.DecodeString(string(compact))
	if err != nil || len(decoded) == 0 || decoded[0] != 0x30 {
		return nil, refuse(ReasonMalformed, "CMS input is neither DER, PEM, nor Base64 DER")
	}
	return decoded, nil
}

func decodeSignedData(in []byte) (*signedData, error) {
	raw, err := decodeEnvelopeBytes(in)
	if err != nil {
		return nil, err
	}
	der, err := berToDER(raw)
	if err != nil {
		return nil, refuse(ReasonMalformed, "%v", err)
	}
	var ci contentInfo
	rest, err := asn1.Unmarshal(der, &ci)
	if err != nil || len(rest) != 0 {
		return nil, refuse(ReasonMalformed, "parse ContentInfo: %v", err)
	}
	if !ci.ContentType.Equal(oidSignedData) {
		return nil, refuse(ReasonMalformed, "unexpected ContentInfo OID %s (want SignedData)", ci.ContentType)
	}
	var sd signedData
	rest, err = asn1.Unmarshal(ci.Content.Bytes, &sd)
	if err != nil || len(rest) != 0 {
		return nil, refuse(ReasonMalformed, "parse SignedData: %v", err)
	}
	if len(sd.SignerInfos) == 0 {
		return nil, refuse(ReasonMalformed, "SignedData has no SignerInfo")
	}
	return &sd, nil
}

func extractEncapsulatedContent(rv asn1.RawValue) ([]byte, error) {
	if len(rv.Bytes) == 0 {
		return nil, refuse(ReasonMissingContent, "CMS envelope has no embedded content; use VerifyDetached")
	}
	var inner asn1.RawValue
	rest, err := asn1.Unmarshal(rv.Bytes, &inner)
	if err != nil || len(rest) != 0 {
		return nil, refuse(ReasonMalformed, "parse eContent: %v", err)
	}
	if inner.Class != asn1.ClassUniversal || inner.Tag != asn1.TagOctetString {
		return nil, refuse(ReasonMalformed, "eContent is not an OCTET STRING")
	}
	if !inner.IsCompound {
		return inner.Bytes, nil
	}
	// Constructed OCTET STRING (segmented BER content normalized to DER).
	var out bytes.Buffer
	cur := inner.Bytes
	for len(cur) > 0 {
		var chunk []byte
		cur, err = asn1.Unmarshal(cur, &chunk)
		if err != nil {
			return nil, refuse(ReasonMalformed, "parse constructed eContent chunk: %v", err)
		}
		out.Write(chunk)
	}
	return out.Bytes(), nil
}

func parseEmbeddedCerts(raw asn1.RawValue) ([]*x509.Certificate, error) {
	if len(raw.Bytes) == 0 {
		return nil, nil
	}
	var certs []*x509.Certificate
	cur := raw.Bytes
	for len(cur) > 0 {
		var elem asn1.RawValue
		var err error
		cur, err = asn1.Unmarshal(cur, &elem)
		if err != nil {
			return nil, refuse(ReasonMalformed, "parse embedded certificate bag: %v", err)
		}
		// Standard X.509 certificates are Universal SEQUENCE (tag 16); skip extended/attr certs.
		if elem.Class == asn1.ClassUniversal && elem.Tag == asn1.TagSequence {
			c, err := x509.ParseCertificate(elem.FullBytes)
			if err != nil {
				return nil, refuse(ReasonMalformed, "parse embedded X.509 cert: %v", err)
			}
			certs = append(certs, c)
		}
	}
	return certs, nil
}

func verifySignedData(sd *signedData, payload io.Reader, attached bool, opts VerifyOptions) (*Verified, error) {
	if len(opts.PinnedCerts) == 0 && opts.Roots == nil {
		return nil, refuse(ReasonNoTrustAnchor, "caller must configure PinnedCerts and/or explicit Roots")
	}
	embeddedCerts, err := parseEmbeddedCerts(sd.Certificates)
	if err != nil {
		return nil, err
	}

	// Collect all distinct digest algorithms needed by SignerInfos so we hash payload in one pass.
	hashers := make(map[crypto.Hash]hash.Hash)
	for _, si := range sd.SignerInfos {
		h, _, err := digestAlgFromOID(si.DigestAlgorithm.Algorithm, opts.AllowLegacySHA1)
		if err != nil {
			return nil, err
		}
		if _, ok := hashers[h]; !ok {
			hashers[h] = h.New()
		}
	}

	writers := make([]io.Writer, 0, len(hashers))
	for _, h := range hashers {
		writers = append(writers, h)
	}
	if _, err := io.Copy(io.MultiWriter(writers...), payload); err != nil {
		return nil, fmt.Errorf("cms: hash payload: %w", err)
	}
	digests := make(map[crypto.Hash][]byte, len(hashers))
	for alg, h := range hashers {
		digests[alg] = h.Sum(nil)
	}

	// Candidate signer certificates: embedded certs + caller's pinned certs (SAP detached .p7s
	// occasionally omits the signer cert when it is pre-exchanged via STRUST).
	candidates := make([]*x509.Certificate, 0, len(embeddedCerts)+len(opts.PinnedCerts))
	candidates = append(candidates, embeddedCerts...)
	candidates = append(candidates, opts.PinnedCerts...)

	var firstVerified *Verified
	for _, si := range sd.SignerInfos {
		v, err := verifySignerInfo(sd, si, digests, candidates, embeddedCerts, attached, opts)
		if err != nil {
			return nil, err
		}
		if firstVerified == nil {
			firstVerified = v
		}
	}
	if firstVerified == nil {
		return nil, refuse(ReasonMalformed, "SignedData has no verified SignerInfo")
	}
	return firstVerified, nil
}

func verifySignerInfo(
	sd *signedData,
	si signerInfo,
	digests map[crypto.Hash][]byte,
	candidates, embeddedCerts []*x509.Certificate,
	attached bool,
	opts VerifyOptions,
) (*Verified, error) {
	hashAlg, hashName, err := digestAlgFromOID(si.DigestAlgorithm.Algorithm, opts.AllowLegacySHA1)
	if err != nil {
		return nil, err
	}
	payloadDigest := digests[hashAlg]

	signerCert, err := matchSignerCert(si.SID, candidates)
	if err != nil {
		return nil, err
	}

	// Enforce minimum signer key strengths before verification.
	switch pub := signerCert.PublicKey.(type) {
	case *rsa.PublicKey:
		if pub.N.BitLen() < minRSABits {
			return nil, refuse(ReasonUnsupportedAlg, "signer RSA key is %d bits (min %d)", pub.N.BitLen(), minRSABits)
		}
	case *ecdsa.PublicKey:
		switch pub.Curve {
		case elliptic.P256(), elliptic.P384(), elliptic.P521():
		default:
			bits := 0
			if pub.Curve != nil {
				bits = pub.Curve.Params().BitSize
			}
			return nil, refuse(ReasonUnsupportedAlg, "signer ECDSA curve is %d bits (min %d)", bits, minECDSABits)
		}
	}

	// Determine the digest to verify cryptographically:
	// If signedAttrs is present, validate content-type + message-digest and hash DER SET(signedAttrs).
	var signingTime *time.Time
	sigDigest := payloadDigest
	if len(si.SignedAttrs.FullBytes) > 0 {
		var err error
		signingTime, err = verifySignedAttrs(si.SignedAttrs, sd.EncapContentInfo.EContentType, payloadDigest)
		if err != nil {
			return nil, err
		}
		// RFC 5652 §5.4: replace implicit [0] tag (0xA0) with EXPLICIT SET OF tag (0x31).
		setBytes := make([]byte, len(si.SignedAttrs.FullBytes))
		copy(setBytes, si.SignedAttrs.FullBytes)
		setBytes[0] = 0x31
		h := hashAlg.New()
		h.Write(setBytes)
		sigDigest = h.Sum(nil)
	}

	sigAlgName, err := verifyCryptoSignature(signerCert.PublicKey, si.SignatureAlgorithm, hashAlg, sigDigest, si.Signature, opts.AllowLegacySHA1)
	if err != nil {
		return nil, err
	}

	// Verify trust anchor and certificate validity window.
	verifyTime := opts.VerifyTime
	if verifyTime.IsZero() {
		if opts.UseSigningTime && signingTime != nil {
			verifyTime = *signingTime
		} else {
			verifyTime = fw.SystemClock().Now().UTC()
		}
	}

	if err := verifyCertTrust(signerCert, embeddedCerts, verifyTime, opts); err != nil {
		return nil, err
	}

	certSum := sha256.Sum256(signerCert.Raw)
	certHex := hex.EncodeToString(certSum[:])
	if len(opts.AllowedCertSHA256) > 0 {
		matched := false
		for _, want := range opts.AllowedCertSHA256 {
			if strings.EqualFold(strings.TrimSpace(want), certHex) {
				matched = true
				break
			}
		}
		if !matched {
			return nil, refuse(ReasonPinMismatch, "signer cert SHA-256 %s not in AllowedCertSHA256", certHex)
		}
	}

	return &Verified{
		Signer:         signerCert,
		CertSHA256:     certHex,
		DigestAlg:      hashName,
		SignatureAlg:   sigAlgName,
		SigningTime:    signingTime,
		ContentTypeOID: sd.EncapContentInfo.EContentType.String(),
		Attached:       attached,
	}, nil
}

func matchSignerCert(sid asn1.RawValue, candidates []*x509.Certificate) (*x509.Certificate, error) {
	// Version 3: [0] IMPLICIT SubjectKeyIdentifier (OCTET STRING)
	if sid.Class == asn1.ClassContextSpecific && sid.Tag == 0 {
		for _, c := range candidates {
			if len(c.SubjectKeyId) > 0 && bytes.Equal(c.SubjectKeyId, sid.Bytes) {
				return c, nil
			}
		}
		return nil, refuse(ReasonSignerNotFound, "no certificate matches SignerIdentifier SKI")
	}
	// Version 1: IssuerAndSerialNumber (SEQUENCE)
	var ias issuerAndSerial
	if rest, err := asn1.Unmarshal(sid.FullBytes, &ias); err != nil || len(rest) != 0 {
		return nil, refuse(ReasonMalformed, "parse IssuerAndSerialNumber: %v", err)
	}
	if ias.SerialNumber == nil {
		return nil, refuse(ReasonMalformed, "IssuerAndSerialNumber missing serial number")
	}
	for _, c := range candidates {
		if c.SerialNumber.Cmp(ias.SerialNumber) == 0 && bytes.Equal(c.RawIssuer, ias.Issuer.FullBytes) {
			return c, nil
		}
	}
	return nil, refuse(ReasonSignerNotFound, "no certificate matches SignerIdentifier IssuerAndSerialNumber")
}

func verifySignedAttrs(raw asn1.RawValue, expectedContentType asn1.ObjectIdentifier, payloadDigest []byte) (*time.Time, error) {
	cur := raw.Bytes
	seenContentType := false
	seenMessageDigest := false
	var signingTime *time.Time

	for len(cur) > 0 {
		var attr attribute
		var err error
		cur, err = asn1.Unmarshal(cur, &attr)
		if err != nil {
			return nil, refuse(ReasonMalformed, "parse signedAttr: %v", err)
		}
		switch {
		case attr.Type.Equal(oidContentType):
			if seenContentType {
				return nil, refuse(ReasonMalformed, "duplicate content-type signedAttr")
			}
			var ct asn1.ObjectIdentifier
			rest, err := asn1.Unmarshal(attr.Values.Bytes, &ct)
			if err != nil || len(rest) != 0 {
				return nil, refuse(ReasonMalformed, "invalid content-type signedAttr")
			}
			if !ct.Equal(expectedContentType) {
				return nil, refuse(ReasonMalformed, "signedAttr content-type %s != eContentType %s", ct, expectedContentType)
			}
			seenContentType = true

		case attr.Type.Equal(oidMessageDigest):
			if seenMessageDigest {
				return nil, refuse(ReasonMalformed, "duplicate message-digest signedAttr")
			}
			var md []byte
			rest, err := asn1.Unmarshal(attr.Values.Bytes, &md)
			if err != nil || len(rest) != 0 {
				return nil, refuse(ReasonMalformed, "invalid message-digest signedAttr")
			}
			if subtle.ConstantTimeCompare(md, payloadDigest) != 1 {
				return nil, refuse(ReasonDigestMismatch, "CMS message-digest does not match payload")
			}
			seenMessageDigest = true

		case attr.Type.Equal(oidSigningTime):
			var t time.Time
			rest, err := asn1.Unmarshal(attr.Values.Bytes, &t)
			if err == nil && len(rest) == 0 {
				utc := t.UTC()
				signingTime = &utc
			}
		}
	}
	if !seenContentType || !seenMessageDigest {
		return nil, refuse(ReasonMalformed, "signedAttrs missing required content-type or message-digest")
	}
	return signingTime, nil
}

func verifyCertTrust(signer *x509.Certificate, embedded []*x509.Certificate, verifyTime time.Time, opts VerifyOptions) error {
	// 1. Direct pinned leaf certificate check (standard for SAP STRUST self-signed PSE certs).
	for _, pinned := range opts.PinnedCerts {
		if pinned != nil && signer.Equal(pinned) {
			if verifyTime.Before(signer.NotBefore) || verifyTime.After(signer.NotAfter) {
				return refuse(ReasonCertExpired, "pinned signer certificate not valid at %s", verifyTime.Format(time.RFC3339))
			}
			return nil
		}
	}

	// 2. Explicit partner CA bundle check (never falls back to OS roots).
	if opts.Roots == nil {
		return refuse(ReasonUntrustedSigner, "signer certificate %q does not match any pinned certificate", signer.Subject.String())
	}
	intermediates := x509.NewCertPool()
	if opts.Intermediates != nil {
		// Copy by re-adding embedded certs; if caller passed Intermediates we can use it directly when no embedded certs.
		intermediates = opts.Intermediates.Clone()
	}
	for _, c := range embedded {
		if !c.Equal(signer) {
			intermediates.AddCert(c)
		}
	}
	_, err := signer.Verify(x509.VerifyOptions{
		Roots:         opts.Roots,
		Intermediates: intermediates,
		CurrentTime:   verifyTime,
		KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageAny},
	})
	if err != nil {
		var certErr x509.CertificateInvalidError
		if errors.As(err, &certErr) && certErr.Reason == x509.Expired {
			return refuse(ReasonCertExpired, "signer certificate expired: %v", err)
		}
		return refuse(ReasonUntrustedSigner, "certificate chain verification failed: %v", err)
	}
	if signer.KeyUsage != 0 && signer.KeyUsage&(x509.KeyUsageDigitalSignature|x509.KeyUsageContentCommitment) == 0 {
		return refuse(ReasonUntrustedSigner, "signer certificate %q keyUsage does not permit digital signature or content commitment", signer.Subject.String())
	}
	return nil
}

func digestAlgFromOID(oid asn1.ObjectIdentifier, allowSHA1 bool) (crypto.Hash, string, error) {
	switch {
	case oid.Equal(oidSHA256):
		return crypto.SHA256, "SHA-256", nil
	case oid.Equal(oidSHA384):
		return crypto.SHA384, "SHA-384", nil
	case oid.Equal(oidSHA512):
		return crypto.SHA512, "SHA-512", nil
	case oid.Equal(oidSHA1):
		if !allowSHA1 {
			return 0, "", refuse(ReasonUnsupportedAlg, "SHA-1 digest refused by default (set AllowLegacySHA1 for legacy SAP ECC)")
		}
		return crypto.SHA1, "SHA-1", nil
	default:
		return 0, "", refuse(ReasonUnsupportedAlg, "unsupported CMS digest OID %s", oid)
	}
}

func verifyCryptoSignature(pub any, sigAlg pkix.AlgorithmIdentifier, hashAlg crypto.Hash, digest, sig []byte, allowSHA1 bool) (string, error) {
	oid := sigAlg.Algorithm
	switch pubKey := pub.(type) {
	case *rsa.PublicKey:
		if oid.Equal(oidRSASSAPSS) {
			saltLen := rsa.PSSSaltLengthAuto
			if len(sigAlg.Parameters.FullBytes) > 0 {
				var params pssParameters
				if rest, err := asn1.Unmarshal(sigAlg.Parameters.FullBytes, &params); err != nil || len(rest) != 0 {
					return "", refuse(ReasonMalformed, "parse RSA-PSS params: %v", err)
				}
				if len(params.HashAlgorithm.Algorithm) > 0 {
					pssHash, _, err := digestAlgFromOID(params.HashAlgorithm.Algorithm, allowSHA1)
					if err != nil {
						return "", err
					}
					if pssHash != hashAlg {
						return "", refuse(ReasonUnsupportedAlg, "RSA-PSS hash mismatch with SignerInfo digestAlgorithm")
					}
				}
				if len(params.MaskGenAlgorithm.Algorithm) > 0 {
					if !params.MaskGenAlgorithm.Algorithm.Equal(oidMGF1) {
						return "", refuse(ReasonUnsupportedAlg, "unsupported RSA-PSS maskGenAlgorithm OID %s", params.MaskGenAlgorithm.Algorithm)
					}
					if len(params.MaskGenAlgorithm.Parameters.FullBytes) == 0 {
						return "", refuse(ReasonMalformed, "RSA-PSS MGF1 missing hash algorithm parameter")
					}
					var mgfHash pkix.AlgorithmIdentifier
					if rest, err := asn1.Unmarshal(params.MaskGenAlgorithm.Parameters.FullBytes, &mgfHash); err != nil || len(rest) != 0 {
						return "", refuse(ReasonMalformed, "parse RSA-PSS MGF1 hash params: %v", err)
					}
					mgfHashAlg, _, err := digestAlgFromOID(mgfHash.Algorithm, allowSHA1)
					if err != nil {
						return "", err
					}
					if mgfHashAlg != hashAlg {
						return "", refuse(ReasonUnsupportedAlg, "RSA-PSS MGF1 hash mismatch with SignerInfo digestAlgorithm")
					}
				}
				if params.TrailerField != 0 && params.TrailerField != 1 {
					return "", refuse(ReasonUnsupportedAlg, "unsupported RSA-PSS trailerField %d", params.TrailerField)
				}
				if params.SaltLength < 0 {
					return "", refuse(ReasonMalformed, "negative RSA-PSS saltLength %d", params.SaltLength)
				}
				if params.SaltLength > 0 {
					saltLen = params.SaltLength
				}
			}
			if err := rsa.VerifyPSS(pubKey, hashAlg, digest, sig, &rsa.PSSOptions{SaltLength: saltLen, Hash: hashAlg}); err != nil {
				return "", refuse(ReasonInvalidSignature, "RSA-PSS verification failed")
			}
			return "RSASSA-PSS", nil
		}
		if err := checkRSASigOID(oid, hashAlg, allowSHA1); err != nil {
			return "", err
		}
		if err := rsa.VerifyPKCS1v15(pubKey, hashAlg, digest, sig); err != nil {
			return "", refuse(ReasonInvalidSignature, "RSA PKCS#1 v1.5 verification failed")
		}
		return "RSA-PKCS1v15", nil

	case *ecdsa.PublicKey:
		if err := checkECDSASigOID(oid, hashAlg, allowSHA1); err != nil {
			return "", err
		}
		if !ecdsa.VerifyASN1(pubKey, digest, sig) {
			return "", refuse(ReasonInvalidSignature, "ECDSA verification failed")
		}
		return "ECDSA", nil

	default:
		return "", refuse(ReasonUnsupportedAlg, "unsupported signer public key type %T", pub)
	}
}

func checkRSASigOID(oid asn1.ObjectIdentifier, hashAlg crypto.Hash, allowSHA1 bool) error {
	switch {
	case oid.Equal(oidRSAEncryption):
		return nil
	case oid.Equal(oidSHA256WithRSA) && hashAlg == crypto.SHA256:
		return nil
	case oid.Equal(oidSHA384WithRSA) && hashAlg == crypto.SHA384:
		return nil
	case oid.Equal(oidSHA512WithRSA) && hashAlg == crypto.SHA512:
		return nil
	case oid.Equal(oidSHA1WithRSA) && hashAlg == crypto.SHA1 && allowSHA1:
		return nil
	default:
		return refuse(ReasonUnsupportedAlg, "unsupported or mismatched RSA signature OID %s", oid)
	}
}

func checkECDSASigOID(oid asn1.ObjectIdentifier, hashAlg crypto.Hash, allowSHA1 bool) error {
	switch {
	case oid.Equal(oidECPublicKey):
		return nil
	case oid.Equal(oidECDSAWithSHA256) && hashAlg == crypto.SHA256:
		return nil
	case oid.Equal(oidECDSAWithSHA384) && hashAlg == crypto.SHA384:
		return nil
	case oid.Equal(oidECDSAWithSHA512) && hashAlg == crypto.SHA512:
		return nil
	case oid.Equal(oidECDSAWithSHA1) && hashAlg == crypto.SHA1 && allowSHA1:
		return nil
	default:
		return refuse(ReasonUnsupportedAlg, "unsupported or mismatched ECDSA signature OID %s", oid)
	}
}

// Keep sha1/sha512 packages linked for crypto.Hash.New() when used.
var (
	_ = sha1.New
	_ = sha512.New384
)
