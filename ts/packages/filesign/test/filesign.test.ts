import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import { FakeClock } from "@seroni/testing";
import {
  ALG_EDDSA,
  ALG_ML_DSA_65,
  ALG_RS256,
  DOMAIN_PREFIX,
  HEADER_CONTENT_DIGEST,
  HEADER_SIGNATURE_MANIFEST,
  JwksFetcher,
  KeySet,
  MAX_HEADER_MANIFEST_BYTES,
  MAX_SIGNATURES,
  POLICY_CLASSICAL,
  POLICY_HYBRID,
  POLICY_PQ,
  VERSION,
  VerificationReason,
  ZIP_MANIFEST_PATH,
  buildDownloadHeaders,
  contentDigestHeader,
  createSignedZip,
  decodeBase64UrlCanonical,
  digestFile,
  encodeBase64Url,
  generateEd25519Key,
  generateMlDsa65Key,
  generateRsaKey,
  handleKeysRequest,
  manifestHeader,
  parseEnvelope,
  parseJwk,
  parseJwks,
  parseManifestHeader,
  parsePolicy,
  parsePrivateKeyPem,
  signDigests,
  signFile,
  signFiles,
  validateKid,
  validatePath,
  verifyEnvelope,
  verifyFile,
  verifyFiles,
  verifySignedZip,
  type SigningKey,
} from "../src/index.ts";

function must<T, E extends { message: string }>(res: { ok: true; value: T } | { ok: false; error: E }): T {
  assert.ok(res.ok, res.ok ? "" : res.error.message);
  return res.value;
}

function signRawPayload(signers: readonly SigningKey[], payloadJson: string): Uint8Array {
  const payloadBytes = new TextEncoder().encode(payloadJson);
  const prefixBytes = new TextEncoder().encode(DOMAIN_PREFIX);
  const input = new Uint8Array(prefixBytes.byteLength + payloadBytes.byteLength);
  input.set(prefixBytes, 0);
  input.set(payloadBytes, prefixBytes.byteLength);

  const signatures = signers.map((sk) => ({
    alg: sk.alg,
    kid: sk.kid,
    sig: encodeBase64Url(sk.signMessage(input)),
  }));
  return new TextEncoder().encode(
    JSON.stringify({
      version: VERSION,
      payloadCanonical: encodeBase64Url(payloadBytes),
      signatures,
    }),
  );
}

describe("fc-file-sig/v1 keys, PEM, and JWKS", () => {
  it("round-trips Ed25519, RSA-2048, and ML-DSA-65 through PKCS#8 PEM and JWKS", () => {
    const ed = must(generateEd25519Key("ed-1"));
    const rsa = must(generateRsaKey("rsa-1", 2048));
    const pq = must(generateMlDsa65Key("pq-1"));

    for (const k of [ed, rsa, pq]) {
      const pem = k.toPrivateKeyPem();
      const parsed = must(parsePrivateKeyPem(k.kid, pem));
      assert.equal(parsed.alg, k.alg);
      assert.equal(parsed.kid, k.kid);
      const msg = new TextEncoder().encode("test-round-trip");
      const sig = parsed.signMessage(msg);
      assert.equal(k.publicKey().verifyMessage(msg, sig), true);
    }

    const ks = must(KeySet.fromSigners([ed, rsa, pq]));
    const jwksBytes = ks.marshalJwks();
    const ks2 = must(parseJwks(jwksBytes));
    assert.equal(must(ks2.key("ed-1"))?.alg, ALG_EDDSA);
    assert.equal(must(ks2.key("rsa-1"))?.alg, ALG_RS256);
    assert.equal(must(ks2.key("pq-1"))?.alg, ALG_ML_DSA_65);
    assert.equal(must(ks2.key("unknown")), null);
  });

  it("validates RSA exponents in parseJwk and rejects private members", () => {
    const rsa = must(generateRsaKey("rsa-exp", 2048));
    const jwkBase = rsa.publicKey().toJwk();
    const nB64 = jwkBase.n!;

    const encodeBigInt = (v: bigint): string => {
      if (v === 0n) return encodeBase64Url(new Uint8Array([0]));
      const bytes: number[] = [];
      let cur = v;
      while (cur > 0n) {
        bytes.unshift(Number(cur & 0xffn));
        cur >>= 8n;
      }
      return encodeBase64Url(new Uint8Array(bytes));
    };

    for (const badE of [0n, 1n, 2n, 4n, 65536n]) {
      const res = parseJwk({ kty: "RSA", use: "sig", alg: ALG_RS256, kid: "rsa-bad", n: nB64, e: encodeBigInt(badE) });
      assert.equal(res.ok, false, `expected e=${badE} to be rejected`);
    }
    for (const goodE of [3n, 65537n]) {
      const res = parseJwk({ kty: "RSA", use: "sig", alg: ALG_RS256, kid: "rsa-ok", n: nB64, e: encodeBigInt(goodE) });
      assert.equal(res.ok, true, `expected e=${goodE} to be accepted`);
      if (res.ok) assert.ok(res.value !== null);
    }

    // Reject private members
    const ed = must(generateEd25519Key("ed-priv"));
    const edWithD = parseJwk({ ...ed.publicKey().toJwk(), d: "AAAA" });
    assert.equal(edWithD.ok, false);

    const pq = must(generateMlDsa65Key("pq-priv"));
    const pqWithPriv = parseJwk({ ...pq.publicKey().toJwk(), priv: "AAAA" });
    assert.equal(pqWithPriv.ok, false);

    // Ignore use=enc keys
    const encRes = parseJwk({ ...ed.publicKey().toJwk(), use: "enc" });
    assert.equal(encRes.ok, true);
    if (encRes.ok) assert.equal(encRes.value, null);
  });

  it("rejects RSA private keys under 2048 bits and duplicate kids", () => {
    const shortRsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const pem = shortRsa.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const res = parsePrivateKeyPem("short-rsa", pem);
    assert.equal(res.ok, false);

    const k1 = must(generateEd25519Key("dup-kid"));
    const k2 = must(generateEd25519Key("dup-kid"));
    const dupRes = KeySet.fromSigners([k1, k2]);
    assert.equal(dupRes.ok, false);
  });
});

describe("fc-file-sig/v1 signing & verification", () => {
  it("signs and verifies single-file and multi-file classical, hybrid, and streaming inputs", async () => {
    const ed = must(generateEd25519Key("ed-1"));
    const rsa = must(generateRsaKey("rsa-1", 2048));
    const pq = must(generateMlDsa65Key("pq-1"));
    const ks = must(KeySet.fromSigners([ed, rsa, pq]));

    const csvBytes = new TextEncoder().encode("id,amount\ninv_1,100.00\ninv_2,250.50\n");
    const clock = FakeClock.atIso("2026-12-09T11:00:00Z");

    // 1. Classical EdDSA via AsyncIterable stream
    async function* chunkedStream(data: Uint8Array): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < data.byteLength; i += 7) {
        yield data.subarray(i, i + 7);
      }
    }

    const signed = must(
      await signFile([ed], "invoices-2026-12.csv", "text/csv; charset=utf-8", chunkedStream(csvBytes), {
        issuer: "https://billing.example.com",
        clientId: "clt_01JCLIENT",
        purpose: "export.invoices",
        metadata: { period: "2026-12" },
        clock,
      }),
    );

    const verified = must(
      await verifyFile(ks, signed.bytes, "", chunkedStream(csvBytes), {
        expectedIssuer: "https://billing.example.com",
        expectedClientId: "clt_01JCLIENT",
        expectedPurpose: "export.invoices",
      }),
    );
    assert.equal(verified.hybrid, false);
    assert.equal(verified.payload.metadata?.["period"], "2026-12");

    // Hybrid policy refuses classical-only
    const hybridFail = await verifyFile(ks, signed.bytes, "", csvBytes, { policy: POLICY_HYBRID });
    assert.equal(hybridFail.ok, false);
    if (!hybridFail.ok) assert.equal(hybridFail.error.reason, VerificationReason.POLICY_NOT_MET);

    // 2. Hybrid multi-file (EdDSA + ML-DSA-65)
    const f1 = new TextEncoder().encode("row1,100\n");
    const f2 = new TextEncoder().encode('{"total":100}');
    const hybridSigned = must(
      await signFiles(
        [ed, pq],
        [
          { path: "data/invoices.csv", contentType: "text/csv", data: f1 },
          { path: "summary.json", contentType: "application/json", data: f2 },
        ],
        {
          issuer: "https://billing.example.com",
          issuedAt: "2026-12-09T11:00:00Z",
          clientId: "clt_01JCLIENT",
          purpose: "export.batch",
        },
      ),
    );

    const filesMap = new Map<string, Uint8Array>([
      ["data/invoices.csv", f1],
      ["summary.json", f2],
    ]);
    const vmHybrid = must(
      await verifyFiles(ks, hybridSigned.bytes, (p) => filesMap.get(p) ?? null, {
        policy: POLICY_HYBRID,
        expectedClientId: "clt_01JCLIENT",
        expectedPurpose: "export.batch",
      }),
    );
    assert.equal(vmHybrid.hybrid, true);
    assert.equal(vmHybrid.signatures.length, 2);

    // Classical-only verifier holding only edKey still accepts hybrid under PolicyClassical
    const edOnly = must(KeySet.fromSigners([ed]));
    const vmClassical = must(
      await verifyFile(edOnly, hybridSigned.bytes, "summary.json", f2, { policy: POLICY_CLASSICAL }),
    );
    assert.equal(vmClassical.hybrid, false);

    // With strictAllSignatures, unknown pq key is refused
    const strictFail = await verifyFile(edOnly, hybridSigned.bytes, "summary.json", f2, {
      policy: POLICY_CLASSICAL,
      strictAllSignatures: true,
    });
    assert.equal(strictFail.ok, false);
    if (!strictFail.ok) assert.equal(strictFail.error.reason, VerificationReason.UNKNOWN_KEY);

    // Wrong key set fails with unknown_key
    const otherKey = must(generateEd25519Key("other-ed"));
    const otherKs = must(KeySet.fromSigners([otherKey]));
    const wrongKeyRes = await verifyFile(otherKs, signed.bytes, "", csvBytes);
    assert.equal(wrongKeyRes.ok, false);
    if (!wrongKeyRes.ok) assert.equal(wrongKeyRes.error.reason, VerificationReason.UNKNOWN_KEY);

    // Tampered payload
    const tamperRes = await verifyFile(ks, hybridSigned.bytes, "summary.json", '{"total":999}', {
      policy: POLICY_HYBRID,
    });
    assert.equal(tamperRes.ok, false);
    if (!tamperRes.ok) assert.equal(tamperRes.error.reason, VerificationReason.DIGEST_MISMATCH);
  });

  it("enforces max signatures (16 allowed, 17 rejected) and rejects duplicate KID", async () => {
    const signers16: SigningKey[] = [];
    for (let i = 0; i < MAX_SIGNATURES; i++) {
      signers16.push(must(generateEd25519Key(`ed-${i}`)));
    }
    const ks16 = must(KeySet.fromSigners(signers16));
    const s16 = must(
      await signFile(signers16, "data.txt", "text/plain", "hello world", {
        issuer: "https://issuer.example",
        issuedAt: "2026-12-10T12:00:00Z",
      }),
    );
    const v16 = must(await verifyEnvelope(ks16, s16.bytes));
    assert.equal(v16.signatures.length, MAX_SIGNATURES);

    const extra = must(generateEd25519Key("ed-extra"));
    const s17 = must(
      await signFile([...signers16, extra], "data.txt", "text/plain", "hello world", {
        issuer: "https://issuer.example",
        issuedAt: "2026-12-10T12:00:00Z",
      }),
    );
    const p17 = parseEnvelope(s17.bytes);
    assert.equal(p17.ok, false);
    if (!p17.ok) assert.equal(p17.error.reason, VerificationReason.MALFORMED);

    const dup = must(
      await signFile([signers16[0]!, signers16[0]!], "data.txt", "text/plain", "hello world", {
        issuer: "https://issuer.example",
        issuedAt: "2026-12-10T12:00:00Z",
      }),
    );
    const vDup = await verifyEnvelope(ks16, dup.bytes);
    assert.equal(vDup.ok, false);
    if (!vDup.ok) assert.equal(vDup.error.reason, VerificationReason.MALFORMED);
  });

  it("enforces strict JSON payload validation (duplicate keys, case variants, trailing tokens)", async () => {
    const sk = must(generateEd25519Key("ed-strict"));
    const ks = must(KeySet.fromSigners([sk]));
    const h256 = encodeBase64Url(new Uint8Array(createHash("sha256").update("abc").digest()));
    const h512 = encodeBase64Url(new Uint8Array(createHash("sha512").update("abc").digest()));
    const fileObj = JSON.stringify({ path: "a.txt", sha256: h256, sha512: h512, sizeBytes: 3 });

    const validPayload = `{"version":"fc-file-sig/v1","issuer":"https://a.test","issuedAt":"2026-12-10T00:00:00Z","files":[${fileObj}],"metadata":{"env":"prod"}}`;
    assert.equal((await verifyEnvelope(ks, signRawPayload([sk], validPayload))).ok, true);

    const badPayloads = [
      `{"version":"fc-file-sig/v1","issuer":"https://a.test","issuer":"https://evil.test","issuedAt":"2026-12-10T00:00:00Z","files":[${fileObj}]}`,
      `{"version":"fc-file-sig/v1","issuer":"https://a.test","issuedAt":"2026-12-10T00:00:00Z","files":[{"path":"a.txt","path":"b.txt","sha256":"${h256}","sha512":"${h512}","sizeBytes":3}]}`,
      `{"version":"fc-file-sig/v1","issuer":"https://a.test","issuedAt":"2026-12-10T00:00:00Z","files":[${fileObj}],"metadata":{"k":"1","k":"2"}}`,
      `{"version":"fc-file-sig/v1","Issuer":"https://a.test","issuedAt":"2026-12-10T00:00:00Z","files":[${fileObj}]}`,
      `{"version":"fc-file-sig/v1","issuer":"https://a.test","ISSUER":"https://evil.test","issuedAt":"2026-12-10T00:00:00Z","files":[${fileObj}]}`,
      `{"version":"fc-file-sig/v1","issuer":"https://a.test","issuedAt":"2026-12-10T00:00:00Z","ClientID":"clt_1","files":[${fileObj}]}`,
      `{"version":"fc-file-sig/v1","issuer":"https://a.test","issuedAt":"2026-12-10T00:00:00Z","files":[{"path":"a.txt","SHA256":"${h256}","sha512":"${h512}","sizeBytes":3}]}`,
      `{"version":"fc-file-sig/v1","issuer":"https://a.test","issuedAt":"2026-12-10T00:00:00Z","files":[${fileObj}]}{"extra":1}`,
    ];
    for (const p of badPayloads) {
      const r = await verifyEnvelope(ks, signRawPayload([sk], p));
      assert.equal(r.ok, false, `expected malformed for ${p}`);
      if (!r.ok) assert.equal(r.error.reason, VerificationReason.MALFORMED);
    }
  });

  it("enforces maxAgeMs expiry boundaries", async () => {
    const sk = must(generateEd25519Key("ed-age"));
    const ks = must(KeySet.fromSigners([sk]));
    const issuedAt = "2026-12-10T10:00:00Z";
    const s = must(
      await signFile([sk], "report.csv", "text/csv", "a,b\n", {
        issuer: "https://issuer.example",
        issuedAt,
      }),
    );

    const hourMs = 3600 * 1000;
    // Exact boundary passes
    assert.equal(
      (await verifyEnvelope(ks, s.bytes, { maxAgeMs: hourMs, now: "2026-12-10T11:00:00Z" })).ok,
      true,
    );
    // 1 second past boundary fails
    const exp = await verifyEnvelope(ks, s.bytes, {
      maxAgeMs: hourMs,
      now: "2026-12-10T11:00:01Z",
    });
    assert.equal(exp.ok, false);
    if (!exp.ok) assert.equal(exp.error.reason, VerificationReason.MANIFEST_EXPIRED);

    // maxAgeMs omitted / 0 disables check
    assert.equal(
      (await verifyEnvelope(ks, s.bytes, { now: "2030-01-01T00:00:00Z" })).ok,
      true,
    );
  });

  it("validates paths, kids, policies, and canonical base64url", () => {
    assert.equal(validatePath("dir/file-1_2.csv").ok, true);
    for (const bad of [
      "",
      "/abs.txt",
      "trail/",
      "a//b",
      "../escape.txt",
      "a/../b",
      "./a",
      "a\\b",
      "space name.txt",
      ZIP_MANIFEST_PATH,
      "a".repeat(513),
    ]) {
      const r = validatePath(bad);
      assert.equal(r.ok, false, `expected invalid path "${bad}"`);
      if (!r.ok) assert.equal(r.error.reason, VerificationReason.INVALID_PATH);
    }

    assert.equal(validateKid("export-key_1.2").ok, true);
    assert.equal(validateKid("").ok, false);
    assert.equal(validateKid("bad/kid").ok, false);
    assert.equal(validateKid("k".repeat(65)).ok, false);

    assert.equal(must(parsePolicy("")), POLICY_CLASSICAL);
    assert.equal(must(parsePolicy("HYBRID")), POLICY_HYBRID);
    assert.equal(must(parsePolicy("pq")), POLICY_PQ);
    assert.equal(parsePolicy("invalid").ok, false);

    // Non-canonical base64url (trailing non-zero bits, padding, whitespace)
    assert.equal(decodeBase64UrlCanonical("AA==").ok, false);
    assert.equal(decodeBase64UrlCanonical("AB").ok, false); // low 4 bits non-zero
    assert.equal(decodeBase64UrlCanonical("AA ").ok, false);
  });
});

describe("fc-file-sig/v1 signed ZIP bundles", () => {
  it("creates and verifies hybrid multi-file signed ZIPs and refuses tampering / zip-slip", async () => {
    const rsa = must(generateRsaKey("rsa-zip", 2048));
    const pq = must(generateMlDsa65Key("pq-zip"));
    const ks = must(KeySet.fromSigners([rsa, pq]));

    const res = must(
      await createSignedZip(
        [rsa, pq],
        [
          { path: "ledger.csv", contentType: "text/csv", data: "acct,val\n1000,42\n" },
          { path: "notes/readme.txt", contentType: "text/plain", data: "Signed export" },
        ],
        {
          issuer: "https://erp.example.com",
          issuedAt: "2026-12-09T11:00:00Z",
          clientId: "clt_ACME",
          purpose: "export.ledger",
        },
      ),
    );

    const vm = must(
      await verifySignedZip(res.zipBytes, ks, {
        policy: POLICY_HYBRID,
        expectedClientId: "clt_ACME",
        expectedPurpose: "export.ledger",
      }),
    );
    assert.equal(vm.hybrid, true);
    assert.equal(vm.payload.files.length, 2);

    // Missing manifest -> file_missing
    const noManifestZip = buildSimpleZip([["only.txt", new TextEncoder().encode("abc")]]);
    const nmRes = await verifySignedZip(noManifestZip, ks);
    assert.equal(nmRes.ok, false);
    if (!nmRes.ok) assert.equal(nmRes.error.reason, VerificationReason.FILE_MISSING);

    // Directory entry -> unexpected_file
    const dirZip = buildSimpleZip([
      ["notes/", new Uint8Array(0)],
      ["ledger.csv", new TextEncoder().encode("acct,val\n1000,42\n")],
      ["notes/readme.txt", new TextEncoder().encode("Signed export")],
      [ZIP_MANIFEST_PATH, res.envelopeBytes],
    ]);
    const dirRes = await verifySignedZip(dirZip, ks);
    assert.equal(dirRes.ok, false);
    if (!dirRes.ok) assert.equal(dirRes.error.reason, VerificationReason.UNEXPECTED_FILE);

    // Missing listed file -> file_missing
    const missingFileZip = buildSimpleZip([
      ["ledger.csv", new TextEncoder().encode("acct,val\n1000,42\n")],
      [ZIP_MANIFEST_PATH, res.envelopeBytes],
    ]);
    const mfRes = await verifySignedZip(missingFileZip, ks);
    assert.equal(mfRes.ok, false);
    if (!mfRes.ok) assert.equal(mfRes.error.reason, VerificationReason.FILE_MISSING);

    // Bytes in front of the archive are signed by nobody, and a program could be there
    const led = await verifySignedZip(Buffer.concat([Buffer.from("#!/bin/sh\nexit 0\n"), res.zipBytes]), ks);
    assert.ok(!led.ok && led.error.reason === VerificationReason.MALFORMED);
  });
});

describe("fc-file-sig/v1 bytes that Go also reads and writes", () => {
  it("exports an ML-DSA-65 key as the seed alone, the only form that Go's x509 reads", () => {
    const key = must(generateMlDsa65Key("pq-1"));
    const pem = key.toPrivateKeyPem();
    const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64");
    assert.equal(der.byteLength, 54);
    const again = must(parsePrivateKeyPem("pq-1", pem));
    assert.deepEqual(again.publicKey().toJwk(), key.publicKey().toJwk());
  });

  it("verifies a ZIP that holds an empty file", async () => {
    const key = must(generateEd25519Key("ed-1"));
    const keys = must(KeySet.fromSigners([key]));
    const zip = must(
      await createSignedZip([key], [{ path: "empty.csv", data: "" }, { path: "a.csv", data: "a" }], {
        issuer: "https://acme.example.test",
      }),
    );
    const res = await verifySignedZip(zip.zipBytes, keys);
    assert.ok(res.ok, res.ok ? "" : res.error.message);
  });

  it("refuses a byte order mark in a payload, a key set and a ZIP entry name", async () => {
    const key = must(generateEd25519Key("ed-1"));
    const keys = must(KeySet.fromSigners([key]));
    const bom = "\ufeff";
    const digest = must(await digestFile("a.csv", undefined, "a"));
    const payload = JSON.stringify({
      version: VERSION,
      issuer: "https://acme.example.test",
      issuedAt: "2026-06-01T12:00:00Z",
      clientId: null, // a null member is an absent one
      files: [digest],
    });
    const good = await verifyEnvelope(keys, signRawPayload([key], payload));
    assert.ok(good.ok, good.ok ? "" : good.error.message);
    const marked = await verifyEnvelope(keys, signRawPayload([key], bom + payload));
    assert.equal(marked.ok ? "valid" : marked.error.reason, VerificationReason.MALFORMED);
    assert.equal(parseJwks(new TextEncoder().encode(bom + JSON.stringify(keys.toJwks()))).ok, false);

    // Three bytes are free in the name "xxxa.csv": put the mark there in both headers.
    const zip = must(
      await createSignedZip([key], [{ path: "xxxa.csv", data: "a" }], {
        issuer: "https://acme.example.test",
      }),
    );
    const bytes = Buffer.from(zip.zipBytes);
    for (let at = bytes.indexOf("xxxa.csv"); at >= 0; at = bytes.indexOf("xxxa.csv", at + 1)) {
      bytes.set([0xef, 0xbb, 0xbf], at);
    }
    const res = await verifySignedZip(new Uint8Array(bytes), keys);
    assert.equal(res.ok ? "valid" : res.error.reason, VerificationReason.INVALID_PATH);
  });
});

describe("fc-file-sig/v1 HTTP headers and JWKSFetcher", () => {
  it("formats Content-Digest, X-FC-Signature-Manifest, and serves JWKS responses", async () => {
    const ed = must(generateEd25519Key("http-ed-1"));
    const ks = must(KeySet.fromSigners([ed]));

    const respGet = handleKeysRequest(ks, "GET");
    assert.equal(respGet.status, 200);
    assert.equal(respGet.headers.get("Content-Type"), "application/json");
    assert.equal(respGet.headers.get("Cache-Control"), "public, max-age=300");
    const jwksBody = await respGet.text();
    assert.equal(must(parseJwks(jwksBody)).key("http-ed-1").ok, true);

    const respHead = handleKeysRequest(ks, "HEAD");
    assert.equal(respHead.status, 200);
    assert.equal((await respHead.text()).length, 0);

    const respPost = handleKeysRequest(ks, "POST");
    assert.equal(respPost.status, 405);
    assert.equal(respPost.headers.get("Allow"), "GET, HEAD");

    const payload = new TextEncoder().encode("hello signed http download");
    const fd = must(await digestFile("report.txt", "text/plain", payload));
    const signed = must(
      signDigests([ed], [fd], { issuer: "https://exports.example.test", purpose: "download.report" }),
    );
    const headers = must(buildDownloadHeaders(fd, signed.bytes));
    assert.ok(headers[HEADER_CONTENT_DIGEST]!.startsWith("sha-256=:"));
    assert.ok(headers[HEADER_CONTENT_DIGEST]!.includes(", sha-512=:"));

    const parsedEnv = must(parseManifestHeader(headers[HEADER_SIGNATURE_MANIFEST]!));
    assert.deepEqual(parsedEnv, signed.bytes);

    // Oversized header manifest (> 12 KiB) refused
    const tooBig = new Uint8Array(MAX_HEADER_MANIFEST_BYTES + 1).fill(0x61);
    const bigRes = manifestHeader(tooBig);
    assert.equal(bigRes.ok, false);
    if (!bigRes.ok) assert.equal(bigRes.error.reason, VerificationReason.ENVELOPE_TOO_LARGE);

    // Content-Digest formatting
    const cd = contentDigestHeader(new Uint8Array(32), new Uint8Array(64));
    assert.ok(cd.includes("sha-256=:") && cd.includes("sha-512=:"));
  });

  it("JwksFetcher enforces HTTPS by default, rejects redirects, caches, and rate-limits unknown-kid refetches", async () => {
    const ed1 = must(generateEd25519Key("ed-1"));
    const ed2 = must(generateEd25519Key("ed-2"));
    const ks1 = must(KeySet.fromSigners([ed1]));
    const ks2 = must(KeySet.fromSigners([ed1, ed2]));

    // Default fetcher refuses http:// before calling fetch
    const httpFetcher = new JwksFetcher("http://insecure.example.test/jwks.json");
    const httpRes = await httpFetcher.key("ed-1");
    assert.equal(httpRes.ok, false);
    if (!httpRes.ok) {
      assert.equal(httpRes.error.reason, VerificationReason.KEY_UNAVAILABLE);
      assert.ok(httpRes.error.detail.includes("https"));
    }

    // Redirect refused
    const redirFetcher = new JwksFetcher("https://redir.example.test/jwks.json", {
      fetch: async () => new Response(null, { status: 302, headers: { Location: "https://evil.test" } }),
    });
    const redirRes = await redirFetcher.key("ed-1");
    assert.equal(redirRes.ok, false);
    if (!redirRes.ok) {
      assert.equal(redirRes.error.reason, VerificationReason.KEY_UNAVAILABLE);
      assert.ok(redirRes.error.detail.includes("redirect"));
    }

    // Caching & rate-limited unknown-kid refetch with FakeClock
    const clock = FakeClock.atIso("2026-12-10T00:00:00Z");
    let fetchCount = 0;
    let activeKs = ks1;
    const fetcher = new JwksFetcher("http://local.test/.well-known/file-signing-keys.json", {
      clock,
      ttlMs: 60_000,
      refetchMinWaitMs: 10_000,
      fetch: async () => {
        fetchCount++;
        return handleKeysRequest(activeKs, "GET");
      },
    });

    assert.equal(must(await fetcher.key("ed-1"))?.kid, "ed-1");
    assert.equal(fetchCount, 1);

    // Cached hit does not refetch
    assert.equal(must(await fetcher.key("ed-1"))?.kid, "ed-1");
    assert.equal(fetchCount, 1);

    // Unknown kid within refetchMinWaitMs returns null without refetching
    activeKs = ks2;
    assert.equal(must(await fetcher.key("ed-2")), null);
    assert.equal(fetchCount, 1);

    // After refetchMinWaitMs passes, unknown kid triggers refresh and finds ed-2
    clock.advanceMs(10_001);
    assert.equal(must(await fetcher.key("ed-2"))?.kid, "ed-2");
    assert.equal(fetchCount, 2);
  });
});

// Minimal helper to build custom test ZIPs (including directories / missing entries)
function buildSimpleZip(files: Array<[string, Uint8Array]>): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (d: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < d.byteLength; i++) c = crcTable[(c ^ d[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const entries = files.map(([name, plain]) => {
    const nameBytes = new TextEncoder().encode(name);
    const compBuf = deflateRawSync(plain);
    const compressed = new Uint8Array(compBuf.buffer, compBuf.byteOffset, compBuf.byteLength);
    return { nameBytes, compressed, crc: crc32(plain), uncompSize: plain.byteLength, offset: 0 };
  });
  let off = 0;
  for (const e of entries) {
    e.offset = off;
    off += 30 + e.nameBytes.byteLength + e.compressed.byteLength;
  }
  const cdStart = off;
  let cdSize = 0;
  for (const e of entries) cdSize += 46 + e.nameBytes.byteLength;
  const out = new Uint8Array(cdStart + cdSize + 22);
  const v = new DataView(out.buffer);
  for (const e of entries) {
    let p = e.offset;
    v.setUint32(p, 0x04034b50, true);
    v.setUint16(p + 4, 20, true);
    v.setUint16(p + 6, 0x0800, true);
    v.setUint16(p + 8, 8, true);
    v.setUint32(p + 14, e.crc, true);
    v.setUint32(p + 18, e.compressed.byteLength, true);
    v.setUint32(p + 22, e.uncompSize, true);
    v.setUint16(p + 26, e.nameBytes.byteLength, true);
    out.set(e.nameBytes, p + 30);
    out.set(e.compressed, p + 30 + e.nameBytes.byteLength);
  }
  let cp = cdStart;
  for (const e of entries) {
    v.setUint32(cp, 0x02014b50, true);
    v.setUint16(cp + 4, 20, true);
    v.setUint16(cp + 6, 20, true);
    v.setUint16(cp + 8, 0x0800, true);
    v.setUint16(cp + 10, 8, true);
    v.setUint32(cp + 16, e.crc, true);
    v.setUint32(cp + 20, e.compressed.byteLength, true);
    v.setUint32(cp + 24, e.uncompSize, true);
    v.setUint16(cp + 28, e.nameBytes.byteLength, true);
    v.setUint32(cp + 42, e.offset, true);
    out.set(e.nameBytes, cp + 46);
    cp += 46 + e.nameBytes.byteLength;
  }
  v.setUint32(cp, 0x06054b50, true);
  v.setUint16(cp + 8, entries.length, true);
  v.setUint16(cp + 10, entries.length, true);
  v.setUint32(cp + 12, cdSize, true);
  v.setUint32(cp + 16, cdStart, true);
  return out;
}
