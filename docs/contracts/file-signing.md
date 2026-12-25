# Contract: file signing and verification

Status: **approved 2026-12-09 by the owner (outbound `fc-file-sig/v1` single- and multi-file ZIP + detached sidecar + HTTP headers with opt-in PQ hybrid; inbound verification of `fc-file-sig/v1`, SAP SSF CMS/PKCS#7, and OpenPGP; XMLDSig intentionally omitted).** Security-sensitive: read section 2 before changing anything here.

Applications export files (CSV, JSON, Parquet, PDFs, accounting/ERP extracts, multi-file archives) and receive signed files from external systems such as SAP. A recipient needs cryptographic proof that a file came from the expected issuer, was not altered after signing, and belongs to the expected client and export purpose — whether verified seconds later over HTTP or years later from cold storage.

This contract specifies four things:

1. **Outbound signing (`fc-file-sig/v1`)**: streaming single-file and multi-file signing with classical algorithms (`EdDSA` / `RS256`) by default and **opt-in post-quantum hybrid** (`EdDSA` or `RS256` alongside `ML-DSA-65`, FIPS 204).
2. **Delivery containers**:
   - **Signed ZIP bundle** (single file to download and archive, holding one or more payload entries plus `META-INF/signature.fcsig.json`),
   - **Detached sidecar** (`<file>.fcsig.json`, for SFTP/S3/object-store workflows),
   - **HTTP download headers** (`Content-Digest` RFC 9530 + `X-FC-Signature-Manifest`),
   - **Public key discovery** (`/.well-known/file-signing-keys.json` JWKS).
3. **Inbound SAP SSF / STRUST verification (CMS / PKCS#7, RFC 5652)**: detached (`.p7s`) and attached (`.p7m`) `SignedData` in DER, PEM, or bare Base64 DER against explicitly pinned certificates or partner CAs.
4. **Inbound OpenPGP verification (RFC 4880 / 9580)**: detached (`.asc` / `.sig`) and inline signed files against explicitly pinned public keys.

**Why XMLDSig is intentionally omitted:** XML canonicalization (C14N), XPath/XSLT transforms, DTD/XXE parsing, and XML Signature Wrapping (XSW) carry a large historical attack surface. XML payloads can be signed and verified as raw opaque bytes with CMS/PKCS#7, OpenPGP, or `fc-file-sig/v1` without invoking an XML parser.

## 1. Key separation and custody

- **Never reuse JWT signing keys for file signing.** File signing keys are dedicated keys loaded via the application's secrets store (`go/secrets`, `framework-core` secrets, AWS Secrets Manager, or local file in dev) or, for platform-managed exports, a dedicated export signing key.
- **Domain separation:** Every `fc-file-sig/v1` signature signs the byte sequence `"fc-file-sig/v1\x00" || payloadCanonical` (where `payloadCanonical` is the raw UTF-8 JSON bytes of the signed payload metadata). A file signature can never verify as a JWT or vice versa.
- **Rotation:** Signers identify each key by `kid` (`[A-Za-z0-9._-]{1,64}`). Verifiers resolve keys by `(alg, kid)` from a pinned key set or a cached JWKS endpoint (`/.well-known/file-signing-keys.json`). Public keys remain in the JWKS for the archive verification window or are pinned alongside long-lived archives.

## 2. Threat model

Assets: integrity and origin authenticity of exported and imported files; signing private keys; trusted partner certificates and PGP public keys.

| Threat | Mitigation |
|---|---|
| Payload tampered in transit or at rest | Both `SHA-256` and `SHA-512` digests (and exact byte length) are bound into the signed manifest; every byte of the payload is hashed in a streaming pass |
| Algorithm confusion (`alg` mismatch or `none`) | Verifiers enforce an explicit algorithm allow-list (`EdDSA`, `RS256`, `ML-DSA-65`) and require the resolved key's `kty`/`alg` to match the signature's `alg` |
| Cross-tenant or cross-purpose replay | `issuer`, optional `clientId`, and `purpose` are bound inside the signed payload; verifiers reject mismatches when expected values are configured |
| Unsigned extra files smuggled into a signed ZIP | `VerifySignedZip` hashes every non-manifest entry in the ZIP and refuses any entry not listed in `files[]`, any missing listed entry, any duplicate entry name, or any zip-slip path (`..`, leading `/`, backslash, control characters) |
| Memory exhaustion from a forged huge signature file | Detached envelopes (`.fcsig.json`, `.p7s`, `.asc`) are capped at `MaxEnvelopeBytes = 256 KiB` before parsing; payload hashing streams in fixed buffers |
| Spoofed SAP CMS certificate signed by a public CA | CMS verification **never** uses OS system root CAs; callers must pass explicit pinned leaf certificates (common for SAP STRUST self-signed PSE certs) or an explicit partner CA pool |
| Legacy weak hashes (MD5 / SHA-1) | Refused by default in CMS and OpenPGP. Legacy SAP ECC SHA-1 requires an explicit `AllowLegacySHA1: true` opt-in |
| Future quantum forgery of long-lived archives | `SHA-512` gives 256-bit post-quantum collision resistance; opting into `PolicyHybrid` signs with **both** a classical key (`EdDSA`/`RS256`) **and** `ML-DSA-65` and requires both to verify |

## 3. Wire format: `fc-file-sig/v1`

An `fc-file-sig/v1` manifest is a UTF-8 JSON document (at most 256 KiB):

```json
{
  "version": "fc-file-sig/v1",
  "payloadCanonical": "<base64url, no padding, of exact signed UTF-8 JSON bytes>",
  "signatures": [
    { "alg": "EdDSA",     "kid": "export-ed-1", "sig": "<base64url, no padding>" },
    { "alg": "ML-DSA-65", "kid": "export-pq-1", "sig": "<base64url, no padding>" }
  ]
}
```

### Signed payload JSON (decoded from `payloadCanonical`)

```json
{
  "version": "fc-file-sig/v1",
  "issuer": "https://billing.example.com",
  "issuedAt": "2026-12-09T11:00:00Z",
  "clientId": "clt_01J...",
  "purpose": "export.invoices",
  "files": [
    {
      "path": "invoices-2026-12.csv",
      "sha256": "<base64url, no padding, 32 bytes>",
      "sha512": "<base64url, no padding, 64 bytes>",
      "sizeBytes": 1849201,
      "contentType": "text/csv; charset=utf-8"
    }
  ],
  "metadata": {
    "period": "2026-12"
  }
}
```

Rules:
- **Never re-serialize before verifying:** The signature is computed over `"fc-file-sig/v1\x00"` concatenated with the raw decoded bytes of `payloadCanonical`. Only after signature verification succeeds is `payloadCanonical` parsed as JSON and its `version` verified to equal `"fc-file-sig/v1"`.
- **Single-file and multi-file unified:** `files` is a non-empty array of entries with distinct safe relative paths (`[A-Za-z0-9._-]+` segments separated by `/`, no `.` or `..` segment, no leading/trailing `/`, max 512 chars, never `META-INF/signature.fcsig.json`). Single-file signing produces a 1-element `files` array.
- **Canonical base64url:** No `=` padding, no whitespace, no non-canonical trailing bits.
- **Algorithms:**
  - `EdDSA`: Ed25519 (RFC 8032), 64-byte signature, JWK `kty=OKP`, `crv=Ed25519`, `alg=EdDSA`.
  - `RS256`: RSA PKCS#1 v1.5 + SHA-256, modulus ≥ 2048 bits, JWK `kty=RSA`, `alg=RS256`.
  - `ML-DSA-65`: pure FIPS 204 ML-DSA-65 (empty context), 1,952-byte public key, 3,309-byte signature, JWK `kty=AKP`, `alg=ML-DSA-65`, `pub`.
- **Verification policies:**
  - `PolicyClassical` (**default**): at least one valid `EdDSA` or `RS256` signature.
  - `PolicyHybrid` (**opt-in**): at least one valid classical (`EdDSA` or `RS256`) signature **AND** at least one valid `ML-DSA-65` signature.
  - `PolicyPQ` (**opt-in**): at least one valid `ML-DSA-65` signature.
- **No silent bad signatures:** If a signature entry names a known key in the key set whose algorithm is allowed, a cryptographically invalid signature fails verification immediately rather than being silently skipped. (During classical-only verification, an `ML-DSA-65` entry may be ignored when the verifier has no ML-DSA key or policy is `PolicyClassical` unless `StrictAllSignatures` is set; if an ML-DSA key IS present and the signature is malformed/tampered, it fails.)

## 4. Delivery shapes

1. **Signed ZIP bundle** (single download, one or many files):
   - Standard ZIP archive containing every payload file at its manifest `path` plus `META-INF/signature.fcsig.json`.
   - `VerifySignedZip` reads `META-INF/signature.fcsig.json` (capped at 256 KiB), verifies its signatures and policy, and streams every other ZIP entry verifying exact path bijection (no missing files, no unsigned extra files, no duplicate entry names) and matching `sha256`, `sha512`, and `sizeBytes`.
2. **Detached sidecar** (`<name>.fcsig.json`):
   - Manifest stored beside one or more files (object store, SFTP, S3, local disk).
3. **HTTP download headers**:
   - `Content-Digest: sha-256=:<std-b64>:, sha-512=:<std-b64>:` (RFC 9530)
   - `X-FC-Signature-Manifest: <base64url of manifest JSON>` (for manifests ≤ 12 KiB; for larger multi-file manifests, serve the sidecar URL or a signed ZIP)
   - `/.well-known/file-signing-keys.json`: JWKS (`{"keys": [...]}`) with `Cache-Control: public, max-age=300`.

## 5. Inbound SAP SSF / STRUST (CMS / PKCS#7, RFC 5652)

Supports verifying CMS `SignedData` (`1.2.840.113549.1.7.2`) produced by SAP `SSF_KRN_SIGN` / `SSF_KRN_SIGN_BY_AS` / STRUST / OpenSSL `openssl cms -sign`:

- **Encodings accepted:** raw binary DER, PEM (`-----BEGIN PKCS7-----` / `-----BEGIN CMS-----`), or bare Base64-encoded DER (with optional line breaks/whitespace, as emitted by SAP ABAP).
- **Modes:**
  - **Detached** (`.p7s` / `.sig` + separate payload stream): `encapContentInfo.eContent` absent; payload is streamed to compute the digest.
  - **Attached / encapsulated** (`.p7m` / `.p7s` with embedded `eContent`): verifies signature over `eContent` (octet string, primitive or constructed) and returns the verified payload bytes.
- **Signed attributes (RFC 5652 §5.3–5.4):**
  - When `signedAttrs` is present, verifies `content-type` (`1.2.840.113549.1.9.3`) matches `encapContentInfo.eContentType`, verifies `message-digest` (`1.2.840.113549.1.9.4`) matches the payload digest in constant time, and verifies the cryptographic signature over the DER-encoded `SET OF Attribute` (tag `0x31`, sorted per DER).
  - When `signedAttrs` is absent, verifies the cryptographic signature directly over the payload digest.
- **Trust & certificate checks:**
  - Caller MUST supply at least one **pinned leaf certificate** (`PinnedCerts`) OR an explicit **partner CA pool** (`Roots`). Never uses OS root CAs.
  - Supports self-signed SAP STRUST PSE certificates directly via `PinnedCerts` (exact DER match) or via `Roots` when a partner CA signs the leaf cert (with optional `Intermediates` or embedded certs from the CMS bag).
  - Checks certificate validity window (`NotBefore <= verifyTime <= NotAfter`), where `verifyTime` defaults to `now` (or explicit `VerifyTime`, or authenticated `signingTime` when caller opts in for historical verification).
  - Refuses RSA keys < 2048 bits, MD5, and (unless `AllowLegacySHA1: true`) SHA-1.

## 6. Inbound OpenPGP (RFC 4880 / 9580)

Supports verifying files signed by SAP Integration Suite (CPI/BTP), banks, and SFTP batch partners:

- **Modes:** Detached signatures (`.asc` ASCII-armored or `.sig` binary + separate payload stream) and inline signed messages (binary signed message or clearsigned, returning the verified payload).
- **Trust & algorithm checks:**
  - Caller MUST supply explicit pinned ASCII-armored or binary OpenPGP public key(s) (`KeyRing`) and optionally required primary key fingerprint(s).
  - Refuses weak hashes (`MD5`, `SHA-1` unless `AllowLegacySHA1: true`) and expired/revoked signing keys at verification time.
  - Accepts RSA keys from 2048 bits, ECDSA and Ed25519. Shorter RSA keys, DSA and every other algorithm are refused with `unsupported_alg`.
  - A key may sign only when its flags say so. Everything in it must be signed by its primary key, and a signing subkey must have signed the primary key in return; otherwise the whole key is left out.
  - A key revoked because its secret leaked counts as revoked for the time before that as well.
  - Only signatures over files count (types 0x00 and 0x01), never those over keys.
  - Rejects unsigned trailing garbage around inline messages and armored signatures.

## 7. Conformance vectors

Shared fixtures live under `conformance/filesign/` and are verified across Go framework, Java framework, TypeScript framework (`@seroni/filesign`, `ts/packages/filesign/test/conformance.test.ts`), and SDKs:
- `fcsig-v1.json`: single-file, multi-file, `EdDSA`, `RS256`, hybrid `EdDSA+ML-DSA-65`, hybrid `RS256+ML-DSA-65`, tampered payload, tampered manifest, wrong `clientId`, wrong `purpose`, wrong `issuer`, algorithm confusion, short/long ML-DSA-65 signature, policy enforcement (`classical` vs `hybrid` vs `pq`).
- `zip-v1.json`: valid single-file & multi-file signed ZIPs (base64), tampered entry, extra unsigned entry, missing entry, zip-slip entry.
- `cms-sap.json`: real OpenSSL-generated SAP-style CMS fixtures — detached DER, detached PEM, detached bare Base64, attached `.p7m` (RSA-SHA256 & ECDSA-P256-SHA256), self-signed PSE cert pinned, CA-chained cert, tampered payload, untrusted signer cert, expired cert, SHA-1 refusal & opt-in.
- `cms-forms.json`: the other forms that OpenSSL writes — RSA-PSS with every salt length, moduli that are no whole number of bytes, SHA-384/512, P-384, signers named by key identifier, certificates left out, several signers, no signed attributes, streamed BER, Base64 and PEM with CRLF, damaged files.
- `cms-chains.json`, `cms-name-constraints.json`: which certificate chains make a signer trusted, given one explicit root.
- `cms-rules.json`: what no signing program writes — certificates that may not issue others, contradicting or repeated attributes and algorithms, and RSA signatures with a wrong padding.
- `pgp.json`: OpenPGP detached ASCII-armored, detached binary, inline signed, tampered payload, untrusted key.
- `pgp-forms.json`: what GnuPG writes — RSA, ECDSA and Ed25519 keys, text signatures, compressed, armored and partial messages, expired keys and signatures, damaged files.
- `pgp-keys.json`, `pgp-rules.json`: which keys may sign a file — subkeys, key flags, cross-signatures, additions by an attacker, revocation, short RSA keys, version 6.
- `pgp-messages.json`: messages with several signers.
