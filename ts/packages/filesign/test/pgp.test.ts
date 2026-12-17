import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { describe, it } from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import { pgp } from "../src/index.ts";
import { crc24 } from "../src/pgp/armor.ts";
import {
  HASH_MD5,
  HASH_SHA1,
  HASH_SHA224,
  HASH_SHA256,
  HASH_SHA384,
  HASH_SHA512,
  PACKET_COMPRESSED,
  PACKET_LITERAL,
  PACKET_ONE_PASS_SIG,
  PACKET_PUBLIC_KEY,
  PACKET_SIGNATURE,
  PACKET_USER_ID,
  PUBKEY_ECDSA,
  PUBKEY_ED25519,
  PUBKEY_EDDSA_LEGACY,
  PUBKEY_RSA,
  SIG_TYPE_BINARY,
  SIG_TYPE_KEY_REVOCATION,
  SIG_TYPE_POSITIVE_CERT,
  SIG_TYPE_TEXT,
  SUBPACKET_CREATION_TIME,
  SUBPACKET_ISSUER_FINGERPRINT,
  SUBPACKET_ISSUER_KEY_ID,
  SUBPACKET_KEY_EXPIRATION,
  SUBPACKET_KEY_FLAGS,
  SUBPACKET_SIG_EXPIRATION,
} from "../src/pgp/packets.ts";

// ---------------------------------------------------------------------------
// Minimal OpenPGP v4 packet builders for comprehensive security & round-trip tests
// ---------------------------------------------------------------------------

function concat(...parts: Uint8Array[]): Uint8Array {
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

function u16be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function encodePacket(tag: number, body: Uint8Array): Uint8Array {
  const hdr = 0xc0 | (tag & 0x3f);
  const len = body.byteLength;
  let lenBytes: Uint8Array;
  if (len < 192) {
    lenBytes = new Uint8Array([len]);
  } else if (len < 8384) {
    const v = len - 192;
    lenBytes = new Uint8Array([(v >>> 8) + 192, v & 0xff]);
  } else {
    lenBytes = concat(new Uint8Array([255]), u32be(len));
  }
  return concat(new Uint8Array([hdr]), lenBytes, body);
}

function encodeMpi(raw: Uint8Array): Uint8Array {
  let i = 0;
  while (i < raw.byteLength && raw[i] === 0) i++;
  if (i === raw.byteLength) return new Uint8Array([0, 0]);
  const trimmed = raw.subarray(i);
  const bits = (trimmed.byteLength - 1) * 8 + (32 - Math.clz32(trimmed[0]!));
  return concat(u16be(bits), trimmed);
}

function encodeSubpacket(type: number, data: Uint8Array): Uint8Array {
  const len = 1 + data.byteLength;
  if (len < 192) {
    return concat(new Uint8Array([len, type]), data);
  }
  const v = len - 192;
  return concat(new Uint8Array([(v >>> 8) + 192, v & 0xff, type]), data);
}

function armorEncode(type: string, body: Uint8Array, corruptCrc = false): string {
  const b64 = Buffer.from(body).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  const c = crc24(body) ^ (corruptCrc ? 1 : 0);
  const crcBytes = new Uint8Array([(c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff]);
  const crcB64 = Buffer.from(crcBytes).toString("base64");
  return `-----BEGIN ${type}-----\n\n${lines.join("\n")}\n=${crcB64}\n-----END ${type}-----`;
}

function hashIdToNode(hashAlgo: number): string {
  switch (hashAlgo) {
    case HASH_MD5:
      return "md5";
    case HASH_SHA1:
      return "sha1";
    case HASH_SHA224:
      return "sha224";
    case HASH_SHA256:
      return "sha256";
    case HASH_SHA384:
      return "sha384";
    case HASH_SHA512:
      return "sha512";
    default:
      throw new Error(`unknown hash ${hashAlgo}`);
  }
}

function hashIdToName(hashAlgo: number): string {
  switch (hashAlgo) {
    case HASH_MD5:
      return "MD5";
    case HASH_SHA1:
      return "SHA1";
    case HASH_SHA224:
      return "SHA224";
    case HASH_SHA256:
      return "SHA256";
    case HASH_SHA384:
      return "SHA384";
    case HASH_SHA512:
      return "SHA512";
    default:
      return "SHA256";
  }
}

interface TestPgpIdentity {
  pubKeyAlgo: number;
  privateKey: KeyObject;
  pubPacketBody: Uint8Array;
  fingerprint: Uint8Array;
  keyId: Uint8Array;
  keyRingBytes: Uint8Array;
}

function derEcdsaSigToRS(der: Uint8Array): [Uint8Array, Uint8Array] {
  // SEQUENCE { INTEGER r, INTEGER s }
  let pos = 2;
  if ((der[1]! & 0x80) !== 0) pos += der[1]! & 0x7f;
  assert.equal(der[pos], 0x02);
  const rLen = der[pos + 1]!;
  const r = der.subarray(pos + 2, pos + 2 + rLen);
  pos += 2 + rLen;
  assert.equal(der[pos], 0x02);
  const sLen = der[pos + 1]!;
  const s = der.subarray(pos + 2, pos + 2 + sLen);
  return [r, s];
}

function buildSigPacket(
  id: TestPgpIdentity,
  sigType: number,
  hashAlgo: number,
  creationSec: number,
  dataParts: Uint8Array[],
  extraHashedSubpackets: Uint8Array[] = [],
): Uint8Array {
  const hashedSubs = concat(
    encodeSubpacket(SUBPACKET_CREATION_TIME, u32be(creationSec)),
    encodeSubpacket(SUBPACKET_ISSUER_FINGERPRINT, concat(new Uint8Array([4]), id.fingerprint)),
    encodeSubpacket(SUBPACKET_ISSUER_KEY_ID, id.keyId),
    ...extraHashedSubpackets,
  );
  const hashHeader = concat(
    new Uint8Array([4, sigType, id.pubKeyAlgo, hashAlgo]),
    u16be(hashedSubs.byteLength),
    hashedSubs,
  );
  const trailer = concat(new Uint8Array([4, 0xff]), u32be(hashHeader.byteLength));
  const fullData = concat(...dataParts, hashHeader, trailer);

  const nodeHash = hashIdToNode(hashAlgo);
  const digestBuf = createHash(nodeHash).update(fullData).digest();
  const digest = new Uint8Array(digestBuf.buffer, digestBuf.byteOffset, digestBuf.byteLength);
  const left16 = digest.subarray(0, 2);

  let sigMaterial: Uint8Array;
  if (id.pubKeyAlgo === PUBKEY_EDDSA_LEGACY) {
    const raw = cryptoSign(null, digest, id.privateKey);
    sigMaterial = concat(encodeMpi(raw.subarray(0, 32)), encodeMpi(raw.subarray(32, 64)));
  } else if (id.pubKeyAlgo === PUBKEY_ED25519) {
    const raw = cryptoSign(null, digest, id.privateKey);
    sigMaterial = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (id.pubKeyAlgo === PUBKEY_RSA) {
    const raw = cryptoSign(nodeHash, fullData, id.privateKey);
    sigMaterial = encodeMpi(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  } else if (id.pubKeyAlgo === PUBKEY_ECDSA) {
    const der = cryptoSign(nodeHash, fullData, id.privateKey);
    const [r, s] = derEcdsaSigToRS(new Uint8Array(der.buffer, der.byteOffset, der.byteLength));
    sigMaterial = concat(encodeMpi(r), encodeMpi(s));
  } else {
    throw new Error(`unsupported pubKeyAlgo ${id.pubKeyAlgo}`);
  }

  const body = concat(hashHeader, u16be(0), left16, sigMaterial);
  return encodePacket(PACKET_SIGNATURE, body);
}

function createTestIdentity(
  kind: "ed25519-legacy" | "ed25519-rfc9580" | "rsa-2048" | "rsa-1024" | "ecdsa-p256",
  creationSec: number,
  opts: { keyExpirationSec?: number; revoked?: boolean } = {},
): TestPgpIdentity {
  let pubKeyAlgo: number;
  let privateKey: KeyObject;
  let pubMaterial: Uint8Array;

  if (kind === "ed25519-legacy" || kind === "ed25519-rfc9580") {
    const kp = generateKeyPairSync("ed25519");
    privateKey = kp.privateKey;
    const jwk = kp.publicKey.export({ format: "jwk" }) as { x: string };
    const pub32 = new Uint8Array(Buffer.from(jwk.x, "base64url"));
    if (kind === "ed25519-legacy") {
      pubKeyAlgo = PUBKEY_EDDSA_LEGACY;
      const oid = Buffer.from("2b06010401da470f01", "hex");
      pubMaterial = concat(
        new Uint8Array([oid.byteLength]),
        oid,
        encodeMpi(concat(new Uint8Array([0x40]), pub32)),
      );
    } else {
      pubKeyAlgo = PUBKEY_ED25519;
      pubMaterial = pub32;
    }
  } else if (kind === "rsa-2048" || kind === "rsa-1024") {
    pubKeyAlgo = PUBKEY_RSA;
    const kp = generateKeyPairSync("rsa", { modulusLength: kind === "rsa-2048" ? 2048 : 1024 });
    privateKey = kp.privateKey;
    const jwk = kp.publicKey.export({ format: "jwk" }) as { n: string; e: string };
    pubMaterial = concat(
      encodeMpi(new Uint8Array(Buffer.from(jwk.n, "base64url"))),
      encodeMpi(new Uint8Array(Buffer.from(jwk.e, "base64url"))),
    );
  } else {
    pubKeyAlgo = PUBKEY_ECDSA;
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    privateKey = kp.privateKey;
    const jwk = kp.publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const oid = Buffer.from("2a8648ce3d030107", "hex");
    const point = concat(
      new Uint8Array([0x04]),
      new Uint8Array(Buffer.from(jwk.x, "base64url")),
      new Uint8Array(Buffer.from(jwk.y, "base64url")),
    );
    pubMaterial = concat(new Uint8Array([oid.byteLength]), oid, encodeMpi(point));
  }

  const pubPacketBody = concat(new Uint8Array([4]), u32be(creationSec), new Uint8Array([pubKeyAlgo]), pubMaterial);
  const fpBuf = createHash("sha1")
    .update(concat(new Uint8Array([0x99]), u16be(pubPacketBody.byteLength), pubPacketBody))
    .digest();
  const fingerprint = new Uint8Array(fpBuf.buffer, fpBuf.byteOffset, fpBuf.byteLength);
  const keyId = fingerprint.subarray(12, 20);

  const id: TestPgpIdentity = {
    pubKeyAlgo,
    privateKey,
    pubPacketBody,
    fingerprint,
    keyId,
    keyRingBytes: new Uint8Array(0),
  };

  const uidBytes = new TextEncoder().encode("Partner <partner@example.test>");
  const keyHashData = concat(new Uint8Array([0x99]), u16be(pubPacketBody.byteLength), pubPacketBody);
  const uidHashData = concat(new Uint8Array([0xb4]), u32be(uidBytes.byteLength), uidBytes);

  // A key signs files only when its self-signature says so.
  const extraSubs: Uint8Array[] = [encodeSubpacket(SUBPACKET_KEY_FLAGS, new Uint8Array([0x03]))];
  if (opts.keyExpirationSec !== undefined) {
    extraSubs.push(encodeSubpacket(SUBPACKET_KEY_EXPIRATION, u32be(opts.keyExpirationSec)));
  }

  const packets: Uint8Array[] = [
    encodePacket(PACKET_PUBLIC_KEY, pubPacketBody),
  ];

  if (opts.revoked) {
    packets.push(
      buildSigPacket(id, SIG_TYPE_KEY_REVOCATION, HASH_SHA256, creationSec, [keyHashData]),
    );
  }

  packets.push(encodePacket(PACKET_USER_ID, uidBytes));
  // Self-certification signature (skip for rsa-1024 only if needed, still valid to emit)
  packets.push(
    buildSigPacket(
      id,
      SIG_TYPE_POSITIVE_CERT,
      HASH_SHA256,
      creationSec,
      [keyHashData, uidHashData],
      extraSubs,
    ),
  );

  return { ...id, keyRingBytes: concat(...packets) };
}

function buildBinaryInline(
  id: TestPgpIdentity,
  payload: Uint8Array,
  opsHash: number,
  sigHash: number,
  creationSec: number,
  opts: { compress?: "zip" | "zlib"; trailingInside?: boolean; trailingOutside?: boolean } = {},
): Uint8Array {
  const ops = encodePacket(
    PACKET_ONE_PASS_SIG,
    concat(new Uint8Array([3, SIG_TYPE_BINARY, opsHash, id.pubKeyAlgo]), id.keyId, new Uint8Array([1])),
  );
  const lit = encodePacket(
    PACKET_LITERAL,
    concat(new Uint8Array([0x62, 8]), new TextEncoder().encode("data.csv"), u32be(creationSec), payload),
  );
  const sig = buildSigPacket(id, SIG_TYPE_BINARY, sigHash, creationSec, [payload]);
  const innerParts = [ops, lit, sig];
  if (opts.trailingInside) {
    innerParts.push(
      encodePacket(
        PACKET_LITERAL,
        concat(
          new Uint8Array([0x62, 9]),
          new TextEncoder().encode("extra.txt"),
          u32be(creationSec),
          new TextEncoder().encode("smuggled"),
        ),
      ),
    );
  }
  const inner = concat(...innerParts);

  let outer: Uint8Array;
  if (opts.compress === "zip") {
    const comp = deflateRawSync(inner);
    outer = encodePacket(
      PACKET_COMPRESSED,
      concat(new Uint8Array([1]), new Uint8Array(comp.buffer, comp.byteOffset, comp.byteLength)),
    );
  } else if (opts.compress === "zlib") {
    const comp = deflateSync(inner);
    outer = encodePacket(
      PACKET_COMPRESSED,
      concat(new Uint8Array([2]), new Uint8Array(comp.buffer, comp.byteOffset, comp.byteLength)),
    );
  } else {
    outer = inner;
  }

  if (opts.trailingOutside) {
    const extra = encodePacket(
      PACKET_LITERAL,
      concat(
        new Uint8Array([0x62, 9]),
        new TextEncoder().encode("outer.txt"),
        u32be(creationSec),
        new TextEncoder().encode("smuggled"),
      ),
    );
    return concat(outer, extra);
  }
  return outer;
}

function buildClearsigned(
  id: TestPgpIdentity,
  text: string,
  hashAlgo: number,
  creationSec: number,
): Uint8Array {
  const canonical = new TextEncoder().encode(text.replace(/\r?\n/g, "\r\n"));
  const sigPkt = buildSigPacket(id, SIG_TYPE_TEXT, hashAlgo, creationSec, [canonical]);
  const armoredSig = armorEncode("PGP SIGNATURE", sigPkt);
  return new TextEncoder().encode(
    `-----BEGIN PGP SIGNED MESSAGE-----\nHash: ${hashIdToName(hashAlgo)}\n\n${text}\n${armoredSig}\n`,
  );
}

describe("OpenPGP round-trip across algorithms and container formats", () => {
  const creationSec = Math.floor(Date.parse("2026-06-01T12:00:00Z") / 1000);
  const nowDate = new Date("2026-06-01T12:00:00Z");
  const payload = new TextEncoder().encode("invoice,100.00\nrow2,200.50");

  for (const kind of ["ed25519-legacy", "ed25519-rfc9580", "rsa-2048", "ecdsa-p256"] as const) {
    it(`round-trips detached (armored & binary) and inline (clearsigned, binary, ZIP, ZLIB) with ${kind}`, async () => {
      const id = createTestIdentity(kind, creationSec);
      const krRes = pgp.parseKeyRing(armorEncode("PGP PUBLIC KEY BLOCK", id.keyRingBytes));
      assert.ok(krRes.ok, krRes.ok ? "" : krRes.error.message);
      const opts: pgp.PgpVerifyOptions = { keyRing: krRes.value, verifyTime: nowDate };

      // Detached binary
      const binSig = buildSigPacket(id, SIG_TYPE_BINARY, HASH_SHA256, creationSec, [payload]);
      const vBin = await pgp.verifyDetached(binSig, payload, opts);
      assert.ok(vBin.ok, vBin.ok ? "" : vBin.error.message);
      assert.equal(vBin.value.inline, false);

      // Detached armored
      const ascSig = armorEncode("PGP SIGNATURE", binSig);
      const vAsc = await pgp.verifyDetached(ascSig, payload, opts);
      assert.ok(vAsc.ok, vAsc.ok ? "" : vAsc.error.message);

      // Clearsigned inline
      const clear = buildClearsigned(id, "invoice,100.00\nrow2,200.50", HASH_SHA256, creationSec);
      const vClear = await pgp.verifyInline(clear, opts);
      assert.ok(vClear.ok, vClear.ok ? "" : vClear.error.message);
      assert.equal(vClear.value.verified.inline, true);
      assert.equal(new TextDecoder().decode(vClear.value.payload), "invoice,100.00\nrow2,200.50");

      // Binary inline (uncompressed, ZIP, ZLIB, and armored PGP MESSAGE)
      for (const compress of [undefined, "zip", "zlib"] as const) {
        const inlineBin = buildBinaryInline(id, payload, HASH_SHA256, HASH_SHA256, creationSec, {
          ...(compress ? { compress } : {}),
        });
        const vInline = await pgp.verifyInline(inlineBin, opts);
        assert.ok(vInline.ok, vInline.ok ? "" : vInline.error.message);
        assert.deepEqual(vInline.value.payload, payload);
      }

      const inlineArmored = armorEncode(
        "PGP MESSAGE",
        buildBinaryInline(id, payload, HASH_SHA256, HASH_SHA256, creationSec, { compress: "zlib" }),
      );
      const vArmoredMsg = await pgp.verifyInline(inlineArmored, opts);
      assert.ok(vArmoredMsg.ok, vArmoredMsg.ok ? "" : vArmoredMsg.error.message);
      assert.deepEqual(vArmoredMsg.value.payload, payload);
    });
  }
});

describe("OpenPGP security policies (hashes, trailing packets, expiry, revocation, key strength)", () => {
  const creationSec = Math.floor(Date.parse("2026-06-01T12:00:00Z") / 1000);
  const nowDate = new Date("2026-06-01T12:00:00Z");
  const payload = new TextEncoder().encode("invoice,100.00");

  it("enforces hash policy across detached, clearsigned, and binary inline paths", async () => {
    const id = createTestIdentity("rsa-2048", creationSec);
    const krRes = pgp.parseKeyRing(id.keyRingBytes);
    assert.ok(krRes.ok);
    const strictOpts: pgp.PgpVerifyOptions = {
      keyRing: krRes.value,
      verifyTime: nowDate,
      allowLegacySha1: false,
    };
    const legacyOpts: pgp.PgpVerifyOptions = {
      keyRing: krRes.value,
      verifyTime: nowDate,
      allowLegacySha1: true,
    };

    // MD5 & SHA-224 ALWAYS refused even with allowLegacySha1: true
    for (const weakHash of [HASH_MD5, HASH_SHA224]) {
      const binSig = buildSigPacket(id, SIG_TYPE_BINARY, weakHash, creationSec, [payload]);
      const ascSig = armorEncode("PGP SIGNATURE", binSig);
      const clear = buildClearsigned(id, "invoice,100.00", weakHash, creationSec);
      const inline = buildBinaryInline(id, payload, weakHash, weakHash, creationSec);

      for (const r of [
        await pgp.verifyDetached(binSig, payload, legacyOpts),
        await pgp.verifyDetached(ascSig, payload, legacyOpts),
        await pgp.verifyInline(clear, legacyOpts),
        await pgp.verifyInline(inline, legacyOpts),
      ]) {
        assert.equal(r.ok, false);
        if (!r.ok) assert.equal(r.error.reason, pgp.PgpReason.UNSUPPORTED_ALG);
      }
    }

    // SHA-1 refused by default, accepted with allowLegacySha1: true
    const sha1Asc = armorEncode(
      "PGP SIGNATURE",
      buildSigPacket(id, SIG_TYPE_BINARY, HASH_SHA1, creationSec, [payload]),
    );
    const sha1Clear = buildClearsigned(id, "invoice,100.00", HASH_SHA1, creationSec);
    const sha1Inline = buildBinaryInline(id, payload, HASH_SHA1, HASH_SHA1, creationSec);

    for (const r of [
      await pgp.verifyDetached(sha1Asc, payload, strictOpts),
      await pgp.verifyInline(sha1Clear, strictOpts),
      await pgp.verifyInline(sha1Inline, strictOpts),
    ]) {
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error.reason, pgp.PgpReason.UNSUPPORTED_ALG);
    }

    assert.equal((await pgp.verifyDetached(sha1Asc, payload, legacyOpts)).ok, true);
    assert.equal((await pgp.verifyInline(sha1Clear, legacyOpts)).ok, true);
    assert.equal((await pgp.verifyInline(sha1Inline, legacyOpts)).ok, true);

    // One-Pass header claims SHA-256 while trailing signature uses SHA-1 -> UNSUPPORTED_ALG
    const mismatched = buildBinaryInline(id, payload, HASH_SHA256, HASH_SHA1, creationSec);
    const rMis = await pgp.verifyInline(mismatched, strictOpts);
    assert.equal(rMis.ok, false);
    if (!rMis.ok) assert.equal(rMis.error.reason, pgp.PgpReason.UNSUPPORTED_ALG);

    // SHA-384 and SHA-512 accepted under strict policy
    for (const strong of [HASH_SHA384, HASH_SHA512]) {
      const s = buildSigPacket(id, SIG_TYPE_BINARY, strong, creationSec, [payload]);
      assert.equal((await pgp.verifyDetached(s, payload, strictOpts)).ok, true);
    }
  });

  it("rejects trailing unsigned packets inside and outside compressed inline messages", async () => {
    const id = createTestIdentity("ed25519-legacy", creationSec);
    const kr = pgp.parseKeyRing(id.keyRingBytes);
    assert.ok(kr.ok);
    const opts: pgp.PgpVerifyOptions = { keyRing: kr.value, verifyTime: nowDate };

    const cases = [
      buildBinaryInline(id, payload, HASH_SHA256, HASH_SHA256, creationSec, {
        trailingInside: true,
      }),
      buildBinaryInline(id, payload, HASH_SHA256, HASH_SHA256, creationSec, {
        compress: "zlib",
        trailingInside: true,
      }),
      buildBinaryInline(id, payload, HASH_SHA256, HASH_SHA256, creationSec, {
        compress: "zlib",
        trailingOutside: true,
      }),
    ];
    for (const msg of cases) {
      const r = await pgp.verifyInline(msg, opts);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error.reason, pgp.PgpReason.MALFORMED);
    }
  });

  it("enforces key expiry, signature expiry, key revocation, RSA >= 2048, and CRC-24", async () => {
    // 1. Key expiration
    const expId = createTestIdentity("ed25519-legacy", creationSec, { keyExpirationSec: 3600 });
    const expKr = pgp.parseKeyRing(expId.keyRingBytes);
    assert.ok(expKr.ok);
    const sig = buildSigPacket(expId, SIG_TYPE_BINARY, HASH_SHA256, creationSec, [payload]);

    // Valid before expiry
    assert.equal(
      (await pgp.verifyDetached(sig, payload, { keyRing: expKr.value, verifyTime: new Date((creationSec + 3600) * 1000) })).ok,
      true,
    );
    // Refused after key expiry
    const expRes = await pgp.verifyDetached(sig, payload, {
      keyRing: expKr.value,
      verifyTime: new Date((creationSec + 3601) * 1000),
    });
    assert.equal(expRes.ok, false);
    if (!expRes.ok) assert.equal(expRes.error.reason, pgp.PgpReason.INVALID_SIGNATURE);

    // 2. Signature expiration
    const expSig = buildSigPacket(
      expId,
      SIG_TYPE_BINARY,
      HASH_SHA256,
      creationSec,
      [payload],
      [encodeSubpacket(SUBPACKET_SIG_EXPIRATION, u32be(60))],
    );
    const sigExpRes = await pgp.verifyDetached(expSig, payload, {
      keyRing: expKr.value,
      verifyTime: new Date((creationSec + 61) * 1000),
    });
    assert.equal(sigExpRes.ok, false);
    if (!sigExpRes.ok) assert.equal(sigExpRes.error.reason, pgp.PgpReason.INVALID_SIGNATURE);

    // 3. Revoked primary key
    const revId = createTestIdentity("ed25519-legacy", creationSec, { revoked: true });
    const revKr = pgp.parseKeyRing(revId.keyRingBytes);
    assert.ok(revKr.ok);
    const revSig = buildSigPacket(revId, SIG_TYPE_BINARY, HASH_SHA256, creationSec, [payload]);
    const revRes = await pgp.verifyDetached(revSig, payload, {
      keyRing: revKr.value,
      verifyTime: nowDate,
    });
    assert.equal(revRes.ok, false);
    if (!revRes.ok) assert.equal(revRes.error.reason, pgp.PgpReason.INVALID_SIGNATURE);

    // 4. RSA 1024-bit key refused
    const weakRsa = createTestIdentity("rsa-1024", creationSec);
    const weakKr = pgp.parseKeyRing(weakRsa.keyRingBytes);
    assert.ok(weakKr.ok);
    const weakSig = buildSigPacket(weakRsa, SIG_TYPE_BINARY, HASH_SHA256, creationSec, [payload]);
    const weakRes = await pgp.verifyDetached(weakSig, payload, {
      keyRing: weakKr.value,
      verifyTime: nowDate,
    });
    assert.equal(weakRes.ok, false);
    if (!weakRes.ok) assert.equal(weakRes.error.reason, pgp.PgpReason.UNSUPPORTED_ALG);

    // 5. Bad CRC-24 refused
    const badCrcAsc = armorEncode("PGP SIGNATURE", sig, true);
    const crcRes = await pgp.verifyDetached(badCrcAsc, payload, {
      keyRing: expKr.value,
      verifyTime: nowDate,
    });
    assert.equal(crcRes.ok, false);
    if (!crcRes.ok) assert.equal(crcRes.error.reason, pgp.PgpReason.MALFORMED);

    // 6. Missing keyRing -> no_trust_anchor
    const noKrRes = await pgp.verifyDetached(sig, payload, { keyRing: null });
    assert.equal(noKrRes.ok, false);
    if (!noKrRes.ok) assert.equal(noKrRes.error.reason, pgp.PgpReason.NO_TRUST_ANCHOR);

    // 7. Oversized detached signature -> envelope_too_large
    const huge = new Uint8Array(pgp.MAX_DETACHED_BYTES + 1);
    const hugeRes = await pgp.verifyDetached(huge, payload, { keyRing: expKr.value });
    assert.equal(hugeRes.ok, false);
    if (!hugeRes.ok) assert.equal(hugeRes.error.reason, pgp.PgpReason.ENVELOPE_TOO_LARGE);
  });
});
