import assert from "node:assert/strict";
import {
  constants as cryptoConstants,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { describe, it } from "node:test";
import { cms } from "../src/index.ts";
import { parseDerElement } from "../src/cms/asn1.ts";

// ---------------------------------------------------------------------------
// Minimal DER encoder helpers for building real X.509 certs & CMS SignedData
// ---------------------------------------------------------------------------

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function derLen(len: number): Uint8Array {
  if (len < 128) return new Uint8Array([len]);
  if (len < 0x100) return new Uint8Array([0x81, len]);
  if (len < 0x10000) return new Uint8Array([0x82, (len >>> 8) & 0xff, len & 0xff]);
  return new Uint8Array([0x83, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff]);
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([tag]), derLen(content.byteLength), content);
}

function derSeq(...items: Uint8Array[]): Uint8Array {
  return derTag(0x30, concatBytes(...items));
}

function derSet(...items: Uint8Array[]): Uint8Array {
  return derTag(0x31, concatBytes(...items));
}

function derInt(val: bigint): Uint8Array {
  if (val === 0n) return derTag(0x02, new Uint8Array([0]));
  const bytes: number[] = [];
  let cur = val;
  while (cur > 0n) {
    bytes.unshift(Number(cur & 0xffn));
    cur >>= 8n;
  }
  if ((bytes[0]! & 0x80) !== 0) bytes.unshift(0);
  return derTag(0x02, new Uint8Array(bytes));
}

function derOid(dotted: string): Uint8Array {
  const parts = dotted.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) enc[j]! |= 0x80;
    out.push(...enc);
  }
  return derTag(0x06, new Uint8Array(out));
}

function derOctet(bytes: Uint8Array): Uint8Array {
  return derTag(0x04, bytes);
}

function derBitString(bytes: Uint8Array, unusedBits = 0): Uint8Array {
  return derTag(0x03, concatBytes(new Uint8Array([unusedBits]), bytes));
}

function derNull(): Uint8Array {
  return new Uint8Array([0x05, 0x00]);
}

function derUtf8(s: string): Uint8Array {
  return derTag(0x0c, new TextEncoder().encode(s));
}

function derUtcTime(d: Date): Uint8Array {
  const p2 = (n: number) => String(n).padStart(2, "0");
  const s =
    p2(d.getUTCFullYear() % 100) +
    p2(d.getUTCMonth() + 1) +
    p2(d.getUTCDate()) +
    p2(d.getUTCHours()) +
    p2(d.getUTCMinutes()) +
    p2(d.getUTCSeconds()) +
    "Z";
  return derTag(0x17, new TextEncoder().encode(s));
}

function derContext(tagNum: number, constructed: boolean, content: Uint8Array): Uint8Array {
  return derTag(0x80 | (constructed ? 0x20 : 0) | tagNum, content);
}

function derAlgId(oid: string, params?: Uint8Array): Uint8Array {
  return params ? derSeq(derOid(oid), params) : derSeq(derOid(oid));
}

function derNameCn(cn: string): Uint8Array {
  return derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn))));
}

interface CertSpec {
  cn: string;
  serial: bigint;
  subjectPub: KeyObject;
  issuerCn: string;
  issuerPriv: KeyObject;
  notBefore: Date;
  notAfter: Date;
  isCa?: boolean;
  /** Bitmask in X.509 KeyUsage bit order (0x80=digitalSig, 0x40=contentCommitment, 0x20=keyEncipherment, 0x04=keyCertSign) */
  keyUsageByte?: number;
}

function createSelfOrCaCert(spec: CertSpec): cms.ParsedCertificate {
  const spkiBuf = spec.subjectPub.export({ type: "spki", format: "der" }) as Buffer;
  const spki = new Uint8Array(spkiBuf.buffer, spkiBuf.byteOffset, spkiBuf.byteLength);

  const isRsaIssuer = spec.issuerPriv.asymmetricKeyType === "rsa";
  const sigAlg = isRsaIssuer
    ? derAlgId("1.2.840.113549.1.1.11", derNull()) // sha256WithRSAEncryption
    : derAlgId("1.2.840.10045.4.3.2"); // ecdsa-with-SHA256

  const exts: Uint8Array[] = [];
  if (spec.isCa) {
    exts.push(
      derSeq(
        derOid("2.5.29.19"),
        new Uint8Array([0x01, 0x01, 0xff]), // critical = true
        derOctet(derSeq(new Uint8Array([0x01, 0x01, 0xff]))),
      ),
    );
  }
  if (spec.keyUsageByte !== undefined) {
    exts.push(
      derSeq(
        derOid("2.5.29.15"),
        new Uint8Array([0x01, 0x01, 0xff]),
        derOctet(derBitString(new Uint8Array([spec.keyUsageByte]), 0)),
      ),
    );
  }

  const tbsFields: Uint8Array[] = [
    derContext(0, true, derInt(2n)), // v3
    derInt(spec.serial),
    sigAlg,
    derNameCn(spec.issuerCn),
    derSeq(derUtcTime(spec.notBefore), derUtcTime(spec.notAfter)),
    derNameCn(spec.cn),
    spki,
  ];
  if (exts.length > 0) {
    tbsFields.push(derContext(3, true, derSeq(...exts)));
  }

  const tbs = derSeq(...tbsFields);
  const sigBuf = cryptoSign("sha256", tbs, spec.issuerPriv);
  const sigBytes = new Uint8Array(sigBuf.buffer, sigBuf.byteOffset, sigBuf.byteLength);
  const certDer = derSeq(tbs, sigAlg, derBitString(sigBytes, 0));

  const parsed = cms.parseX509CertDer(certDer);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
  return parsed.value;
}

function buildDetachedCms(
  signerCert: cms.ParsedCertificate,
  digestOid: string,
  sigAlgDer: Uint8Array,
  sigBytes: Uint8Array,
): Uint8Array {
  const sid = derSeq(signerCert.rawIssuer, derInt(signerCert.serialNumber));
  const signerInfo = derSeq(
    derInt(1n),
    sid,
    derAlgId(digestOid),
    sigAlgDer,
    derOctet(sigBytes),
  );
  const signedData = derSeq(
    derInt(1n),
    derSet(derAlgId(digestOid)),
    derSeq(derOid("1.2.840.113549.1.7.1")), // id-data (detached)
    derContext(0, true, signerCert.raw),
    derSet(signerInfo),
  );
  return derSeq(
    derOid("1.2.840.113549.1.7.2"),
    derContext(0, true, signedData),
  );
}

describe("CMS BER-to-DER normalization & envelope parsing", () => {
  it("passes canonical DER through with zero copies and rejects trailing bytes", () => {
    const canonical = new Uint8Array([0x30, 0x05, 0x02, 0x01, 0x01, 0x05, 0x00]);
    const res = cms.berToDer(canonical);
    assert.ok(res.ok);
    assert.equal(res.value, canonical);

    const trailing = new Uint8Array([...canonical, 0x00]);
    assert.equal(cms.berToDer(trailing).ok, false);
  });

  it("normalizes indefinite-length BER and non-minimal definite lengths", () => {
    // SEQUENCE (indefinite) { OCTET STRING (non-minimal 0x81 0x02) "hi" } EOC
    const ber = new Uint8Array([0x30, 0x80, 0x04, 0x81, 0x02, 0x68, 0x69, 0x00, 0x00]);
    const res = cms.berToDer(ber);
    assert.ok(res.ok, res.ok ? "" : res.error);
    assert.deepEqual(res.value, new Uint8Array([0x30, 0x04, 0x04, 0x02, 0x68, 0x69]));

    // Primitive indefinite length must fail
    const badPrim = new Uint8Array([0x04, 0x80, 0x68, 0x69, 0x00, 0x00]);
    assert.equal(cms.berToDer(badPrim).ok, false);
  });

  it("preserves trailing whitespace bytes in raw DER envelopes", () => {
    for (const tail of [0x09, 0x0a, 0x0d, 0x20]) {
      const rawDer = new Uint8Array([0x30, 0x03, 0x04, 0x01, tail]);
      const res = cms.decodeEnvelopeBytes(rawDer);
      assert.ok(res.ok);
      assert.deepEqual(res.value, rawDer);
    }
  });

  it("rejects trailing bytes inside SignerIdentifier IssuerAndSerialNumber", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const cert = createSelfOrCaCert({
      cn: "trailing-sid",
      serial: 401n,
      subjectPub: kp.publicKey,
      issuerCn: "trailing-sid",
      issuerPriv: kp.privateKey,
      notBefore: new Date(now.getTime() - 3600_000),
      notAfter: new Date(now.getTime() + 86400_000),
      keyUsageByte: 0x80,
    });
    const iasDer = derSeq(cert.rawIssuer, derInt(cert.serialNumber));
    const elemOk = parseDerElement(iasDer);
    assert.ok(elemOk.ok);
    const matched = cms.matchSignerCert(elemOk.value, [cert]);
    assert.ok(matched.ok);

    // Corrupt fullBytes with trailing garbage
    const corrupted = concatBytes(iasDer, new Uint8Array([0x05, 0x00]));
    const fakeElem = { ...elemOk.value, fullBytes: corrupted };
    const bad = cms.matchSignerCert(fakeElem, [cert]);
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.error.reason, cms.CmsReason.MALFORMED);
  });
});

describe("CMS security policy enforcement", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const notBefore = new Date(now.getTime() - 3600_000);
  const notAfter = new Date(now.getTime() + 86400_000);

  it("enforces CA leaf certificate KeyUsage (digitalSignature / contentCommitment / omitted vs keyEncipherment)", async () => {
    const caKp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const caCert = createSelfOrCaCert({
      cn: "Test Partner Root CA",
      serial: 1n,
      subjectPub: caKp.publicKey,
      issuerCn: "Test Partner Root CA",
      issuerPriv: caKp.privateKey,
      notBefore,
      notAfter,
      isCa: true,
      keyUsageByte: 0x04 | 0x02, // keyCertSign | cRLSign
    });

    const payload = new TextEncoder().encode("invoice payload");
    const cases: Array<{ name: string; ku: number | undefined; wantReason: string | null }> = [
      { name: "digital_signature_allowed", ku: 0x80, wantReason: null },
      { name: "content_commitment_allowed", ku: 0x40, wantReason: null },
      { name: "omitted_key_usage_allowed", ku: undefined, wantReason: null },
      { name: "encryption_only_rejected", ku: 0x20, wantReason: cms.CmsReason.UNTRUSTED_SIGNER },
    ];

    for (let i = 0; i < cases.length; i++) {
      const tc = cases[i]!;
      const leafKp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const leafCert = createSelfOrCaCert({
        cn: tc.name,
        serial: BigInt(100 + i),
        subjectPub: leafKp.publicKey,
        issuerCn: "Test Partner Root CA",
        issuerPriv: caKp.privateKey,
        notBefore,
        notAfter,
        ...(tc.ku !== undefined ? { keyUsageByte: tc.ku } : {}),
      });
      const sigBuf = cryptoSign("sha256", payload, leafKp.privateKey);
      const cmsDer = buildDetachedCms(
        leafCert,
        "2.16.840.1.101.3.4.2.1",
        derAlgId("1.2.840.10045.4.3.2"),
        new Uint8Array(sigBuf.buffer, sigBuf.byteOffset, sigBuf.byteLength),
      );

      const res = await cms.verifyDetached(cmsDer, payload, {
        roots: [caCert],
        verifyTime: now,
      });
      if (tc.wantReason === null) {
        assert.ok(res.ok, `${tc.name}: ${res.ok ? "" : res.error.message}`);
      } else {
        assert.equal(res.ok, false, `${tc.name}: expected error`);
        if (!res.ok) assert.equal(res.error.reason, tc.wantReason);
      }
    }
  });

  it("enforces ECDSA curve strength (rejects P-224, accepts P-384)", async () => {
    const payload = new TextEncoder().encode("ecdsa curve test");

    // P-224 rejected
    const p224 = generateKeyPairSync("ec", { namedCurve: "secp224r1" });
    const p224Cert = createSelfOrCaCert({
      cn: "p224-signer",
      serial: 201n,
      subjectPub: p224.publicKey,
      issuerCn: "p224-signer",
      issuerPriv: p224.privateKey,
      notBefore,
      notAfter,
      keyUsageByte: 0x80,
    });
    const p224Sig = cryptoSign("sha256", payload, p224.privateKey);
    const p224Cms = buildDetachedCms(
      p224Cert,
      "2.16.840.1.101.3.4.2.1",
      derAlgId("1.2.840.10045.4.3.2"),
      new Uint8Array(p224Sig.buffer, p224Sig.byteOffset, p224Sig.byteLength),
    );
    const r224 = await cms.verifyDetached(p224Cms, payload, {
      pinnedCerts: [p224Cert],
      verifyTime: now,
    });
    assert.equal(r224.ok, false);
    if (!r224.ok) assert.equal(r224.error.reason, cms.CmsReason.UNSUPPORTED_ALG);

    // P-384 accepted
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const p384Cert = createSelfOrCaCert({
      cn: "p384-signer",
      serial: 202n,
      subjectPub: p384.publicKey,
      issuerCn: "p384-signer",
      issuerPriv: p384.privateKey,
      notBefore,
      notAfter,
      keyUsageByte: 0x80,
    });
    const p384Sig = cryptoSign("sha256", payload, p384.privateKey);
    const p384Cms = buildDetachedCms(
      p384Cert,
      "2.16.840.1.101.3.4.2.1",
      derAlgId("1.2.840.10045.4.3.2"),
      new Uint8Array(p384Sig.buffer, p384Sig.byteOffset, p384Sig.byteLength),
    );
    const r384 = await cms.verifyDetached(p384Cms, payload, {
      pinnedCerts: [p384Cert],
      verifyTime: now,
    });
    assert.ok(r384.ok, r384.ok ? "" : r384.error.message);
    assert.equal(r384.value.signatureAlg, "ECDSA");
  });

  it("validates RSA-PSS parameters (hash, MGF1 OID/hash, trailerField)", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const cert = createSelfOrCaCert({
      cn: "pss-signer",
      serial: 301n,
      subjectPub: rsa.publicKey,
      issuerCn: "pss-signer",
      issuerPriv: rsa.privateKey,
      notBefore,
      notAfter,
      keyUsageByte: 0x80,
    });
    const payload = new TextEncoder().encode("rsa-pss payload");
    const sigBuf = cryptoSign("sha256", payload, {
      key: rsa.privateKey,
      padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    });
    const sig = new Uint8Array(sigBuf.buffer, sigBuf.byteOffset, sigBuf.byteLength);

    const makePssAlg = (
      hashOid: string,
      mgfOid: string,
      mgfHashOid: string,
      trailer: bigint,
    ): Uint8Array => {
      const params = derSeq(
        derContext(0, true, derAlgId(hashOid)),
        derContext(1, true, derAlgId(mgfOid, derAlgId(mgfHashOid))),
        derContext(2, true, derInt(32n)),
        derContext(3, true, derInt(trailer)),
      );
      return derAlgId("1.2.840.113549.1.1.10", params);
    };

    const sha256 = "2.16.840.1.101.3.4.2.1";
    const sha384 = "2.16.840.1.101.3.4.2.2";
    const mgf1 = "1.2.840.113549.1.1.8";

    // Valid
    const validCms = buildDetachedCms(cert, sha256, makePssAlg(sha256, mgf1, sha256, 1n), sig);
    const validRes = await cms.verifyDetached(validCms, payload, {
      pinnedCerts: [cert],
      verifyTime: now,
    });
    assert.ok(validRes.ok, validRes.ok ? "" : validRes.error.message);
    assert.equal(validRes.value.signatureAlg, "RSASSA-PSS");

    // Mismatched MGF1 hash
    const badMgfHash = buildDetachedCms(cert, sha256, makePssAlg(sha256, mgf1, sha384, 1n), sig);
    const r1 = await cms.verifyDetached(badMgfHash, payload, {
      pinnedCerts: [cert],
      verifyTime: now,
    });
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.error.reason, cms.CmsReason.UNSUPPORTED_ALG);

    // Non-MGF1 OID
    const badMgfOid = buildDetachedCms(cert, sha256, makePssAlg(sha256, sha256, sha256, 1n), sig);
    const r2 = await cms.verifyDetached(badMgfOid, payload, {
      pinnedCerts: [cert],
      verifyTime: now,
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.error.reason, cms.CmsReason.UNSUPPORTED_ALG);

    // Bad trailerField != 1
    const badTrailer = buildDetachedCms(cert, sha256, makePssAlg(sha256, mgf1, sha256, 2n), sig);
    const r3 = await cms.verifyDetached(badTrailer, payload, {
      pinnedCerts: [cert],
      verifyTime: now,
    });
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.error.reason, cms.CmsReason.UNSUPPORTED_ALG);

    // Missing trust anchor
    const rNoTrust = await cms.verifyDetached(validCms, payload, { verifyTime: now });
    assert.equal(rNoTrust.ok, false);
    if (!rNoTrust.ok) assert.equal(rNoTrust.error.reason, cms.CmsReason.NO_TRUST_ANCHOR);

    // Detached envelope passed to verifyAttached -> missing_content
    const rMissing = await cms.verifyAttached(validCms, { pinnedCerts: [cert], verifyTime: now });
    assert.equal(rMissing.ok, false);
    if (!rMissing.ok) assert.equal(rMissing.error.reason, cms.CmsReason.MISSING_CONTENT);
  });
});
