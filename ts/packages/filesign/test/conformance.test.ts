import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readConformanceJson } from "@seroni/testing";
import {
  cms,
  parseJwks,
  pgp,
  verifyFiles,
  verifySignedZip,
  type Policy,
} from "../src/index.ts";

interface FcSigVector {
  description: string;
  issuer: string;
  jwks: unknown;
  cases: Array<{
    name: string;
    policy: string;
    expectedIssuer?: string;
    expectedClientId?: string;
    expectedPurpose?: string;
    envelope: unknown;
    files: Record<string, string>;
    expect: string;
    expectHybrid?: boolean;
  }>;
}

interface ZipVector {
  description: string;
  jwks: unknown;
  cases: Array<{
    name: string;
    policy: string;
    expectedClientId?: string;
    expectedPurpose?: string;
    zipBase64: string;
    expect: string;
    expectHybrid?: boolean;
  }>;
}

interface CmsVector {
  description: string;
  now: string;
  certsPem: string[];
  caCertPem: string;
  cases: Array<{
    name: string;
    attached: boolean;
    useCa?: boolean;
    allowLegacySha1?: boolean;
    pinSha256?: string;
    signatureBase64: string;
    payloadBase64?: string;
    expect: string;
  }>;
}

interface PgpVector {
  description: string;
  now: string;
  publicKeyAsc: string;
  fingerprint: string;
  cases: Array<{
    name: string;
    inline: boolean;
    pinFingerprint?: string;
    signatureBase64: string;
    payloadBase64?: string;
    expect: string;
  }>;
}

describe("Conformance: filesign/fcsig-v1.json", () => {
  const vec = readConformanceJson<FcSigVector>("filesign/fcsig-v1.json");
  const ksRes = parseJwks(JSON.stringify(vec.jwks));
  assert.ok(ksRes.ok, ksRes.ok ? "" : ksRes.error.message);
  const ks = ksRes.value;

  assert.ok(vec.cases.length >= 15, `expected >= 15 fcsig-v1 cases, got ${vec.cases.length}`);

  for (const tc of vec.cases) {
    it(tc.name, async () => {
      const decoded = new Map<string, Uint8Array>();
      for (const [p, b64] of Object.entries(tc.files)) {
        const buf = Buffer.from(b64, "base64");
        decoded.set(p, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      }

      const res = await verifyFiles(
        ks,
        JSON.stringify(tc.envelope),
        (p) => decoded.get(p) ?? null,
        {
          policy: tc.policy as Policy,
          ...(tc.expectedIssuer !== undefined ? { expectedIssuer: tc.expectedIssuer } : {}),
          ...(tc.expectedClientId !== undefined
            ? { expectedClientId: tc.expectedClientId }
            : {}),
          ...(tc.expectedPurpose !== undefined ? { expectedPurpose: tc.expectedPurpose } : {}),
        },
      );

      const got = res.ok ? "valid" : res.error.reason;
      assert.equal(got, tc.expect, res.ok ? "" : res.error.message);
      if (res.ok) {
        assert.equal(res.value.hybrid, Boolean(tc.expectHybrid));
      }
    });
  }
});

describe("Conformance: filesign/zip-v1.json", () => {
  const vec = readConformanceJson<ZipVector>("filesign/zip-v1.json");
  const ksRes = parseJwks(JSON.stringify(vec.jwks));
  assert.ok(ksRes.ok, ksRes.ok ? "" : ksRes.error.message);
  const ks = ksRes.value;

  assert.ok(vec.cases.length >= 6, `expected >= 6 zip-v1 cases, got ${vec.cases.length}`);

  for (const tc of vec.cases) {
    it(tc.name, async () => {
      const buf = Buffer.from(tc.zipBase64, "base64");
      const zipBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

      const res = await verifySignedZip(zipBytes, ks, {
        policy: tc.policy as Policy,
        ...(tc.expectedClientId !== undefined ? { expectedClientId: tc.expectedClientId } : {}),
        ...(tc.expectedPurpose !== undefined ? { expectedPurpose: tc.expectedPurpose } : {}),
      });

      const got = res.ok ? "valid" : res.error.reason;
      assert.equal(got, tc.expect, res.ok ? "" : res.error.message);
      if (res.ok) {
        assert.equal(res.value.hybrid, Boolean(tc.expectHybrid));
      }
    });
  }
});

describe("Conformance: filesign/cms-sap.json", () => {
  const vec = readConformanceJson<CmsVector>("filesign/cms-sap.json");
  const pinned: cms.ParsedCertificate[] = [];
  for (const pem of vec.certsPem) {
    const res = cms.parseCertificatesPem(pem);
    assert.ok(res.ok, res.ok ? "" : res.error.message);
    pinned.push(...res.value);
  }
  const caRes = cms.parseCertificatesPem(vec.caCertPem);
  assert.ok(caRes.ok, caRes.ok ? "" : caRes.error.message);
  const roots = caRes.value;

  assert.ok(vec.cases.length >= 13, `expected >= 13 cms-sap cases, got ${vec.cases.length}`);

  for (const tc of vec.cases) {
    it(tc.name, async () => {
      const sigBuf = Buffer.from(tc.signatureBase64, "base64");
      const sigBytes = new Uint8Array(sigBuf.buffer, sigBuf.byteOffset, sigBuf.byteLength);

      const opts: cms.CmsVerifyOptions = {
        verifyTime: vec.now,
        allowLegacySha1: Boolean(tc.allowLegacySha1),
        ...(tc.useCa ? { roots } : { pinnedCerts: pinned }),
        ...(tc.pinSha256 ? { allowedCertSha256: [tc.pinSha256] } : {}),
      };

      if (tc.attached) {
        const res = await cms.verifyAttached(sigBytes, opts);
        const got = res.ok ? "valid" : res.error.reason;
        assert.equal(got, tc.expect, res.ok ? "" : res.error.message);
        if (res.ok && tc.payloadBase64) {
          const wantBuf = Buffer.from(tc.payloadBase64, "base64");
          assert.deepEqual(
            Buffer.from(res.value.payload),
            wantBuf,
            "attached CMS payload mismatch",
          );
        }
      } else {
        const payBuf = Buffer.from(tc.payloadBase64 ?? "", "base64");
        const payload = new Uint8Array(payBuf.buffer, payBuf.byteOffset, payBuf.byteLength);
        const res = await cms.verifyDetached(sigBytes, payload, opts);
        const got = res.ok ? "valid" : res.error.reason;
        assert.equal(got, tc.expect, res.ok ? "" : res.error.message);
      }
    });
  }
});

describe("Conformance: filesign/pgp.json", () => {
  const vec = readConformanceJson<PgpVector>("filesign/pgp.json");
  const krRes = pgp.parseKeyRing(vec.publicKeyAsc);
  assert.ok(krRes.ok, krRes.ok ? "" : krRes.error.message);
  const keyRing = krRes.value;

  assert.equal(keyRing.entities.length, 1);
  assert.equal(keyRing.entities[0]!.primaryKey.fingerprintHex, vec.fingerprint);
  assert.ok(vec.cases.length >= 7, `expected >= 7 pgp cases, got ${vec.cases.length}`);

  for (const tc of vec.cases) {
    it(tc.name, async () => {
      const sigBuf = Buffer.from(tc.signatureBase64, "base64");
      const sigBytes = new Uint8Array(sigBuf.buffer, sigBuf.byteOffset, sigBuf.byteLength);

      const opts: pgp.PgpVerifyOptions = {
        keyRing,
        verifyTime: vec.now,
        ...(tc.pinFingerprint ? { allowedFingerprints: [tc.pinFingerprint] } : {}),
      };

      if (tc.inline) {
        const res = await pgp.verifyInline(sigBytes, opts);
        const got = res.ok ? "valid" : res.error.reason;
        assert.equal(got, tc.expect, res.ok ? "" : res.error.message);
        if (res.ok && tc.payloadBase64) {
          const want = Buffer.from(tc.payloadBase64, "base64").toString("utf8").trim();
          const gotStr = Buffer.from(res.value.payload).toString("utf8").trim();
          assert.equal(gotStr, want, "inline PGP payload mismatch");
        }
      } else {
        const payBuf = Buffer.from(tc.payloadBase64 ?? "", "base64");
        const payload = new Uint8Array(payBuf.buffer, payBuf.byteOffset, payBuf.byteLength);
        const res = await pgp.verifyDetached(sigBytes, payload, opts);
        const got = res.ok ? "valid" : res.error.reason;
        assert.equal(got, tc.expect, res.ok ? "" : res.error.message);
      }
    });
  }
});
