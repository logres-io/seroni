import { constants as bufferConstants } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { err, ok, parseRfc3339, type Result } from "@seroni/core";
import { decodeBase64UrlCanonical, encodeBase64Url } from "./base64url.ts";
import type { KeySource, SigningKey } from "./keys.ts";
import { iterateByteInput, signDigests } from "./sign.ts";
import {
  MAX_ENVELOPE_BYTES,
  VerificationReason,
  ZIP_MANIFEST_PATH,
  validatePath,
  verificationError,
  type Envelope,
  type FileDigest,
  type FileInput,
  type SignOptions,
  type VerificationError,
  type VerifiedManifest,
  type VerifyOptions,
} from "./types.ts";
import { verifyEnvelope } from "./verify.ts";

const UTF8_ENCODER = new TextEncoder();
// Bytes that are not UTF-8, and a byte order mark, stay visible: validatePath refuses them.
const ENTRY_NAME_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

const SIG_LFH = 0x04034b50;
const SIG_CDH = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD_LOC = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_UTF8 = 0x0800;

// IEEE 802.3 CRC-32 table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dateToDos(d: Date): { time: number; date: number } {
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = Math.floor(d.getUTCSeconds() / 2);
  return {
    time: (hours << 11) | (minutes << 5) | seconds,
    date: ((year - 1980) << 9) | (month << 5) | day,
  };
}

function resolveDate(issuedAt: SignOptions["issuedAt"]): Date | null {
  if (issuedAt === undefined) return null;
  if (issuedAt instanceof Date) return Number.isFinite(issuedAt.getTime()) ? issuedAt : null;
  if (typeof issuedAt === "string") {
    const p = parseRfc3339(issuedAt);
    return p.ok ? new Date(p.value) : null;
  }
  return new Date(issuedAt);
}

async function readAllBytes(input: FileInput["data"]): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input;
  if (typeof input === "string") return UTF8_ENCODER.encode(input);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const c of iterateByteInput(input)) {
    chunks.push(c);
    total += c.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

interface ZipWriteEntry {
  readonly nameBytes: Uint8Array;
  readonly compressed: Uint8Array;
  readonly crc: number;
  readonly compSize: number;
  readonly uncompSize: number;
  readonly method: number;
  readonly dosTime: number;
  readonly dosDate: number;
  localOffset: number;
}

function buildZipArchive(entries: readonly ZipWriteEntry[]): Uint8Array {
  let offset = 0;
  for (const e of entries) {
    e.localOffset = offset;
    offset += 30 + e.nameBytes.byteLength + e.compSize;
  }
  const cdStart = offset;
  let cdSize = 0;
  for (const e of entries) {
    cdSize += 46 + e.nameBytes.byteLength;
  }
  const totalSize = cdStart + cdSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Local file headers + data
  for (const e of entries) {
    let p = e.localOffset;
    view.setUint32(p, SIG_LFH, true);
    view.setUint16(p + 4, 20, true); // version needed 2.0
    view.setUint16(p + 6, FLAG_UTF8, true);
    view.setUint16(p + 8, e.method, true);
    view.setUint16(p + 10, e.dosTime, true);
    view.setUint16(p + 12, e.dosDate, true);
    view.setUint32(p + 14, e.crc, true);
    view.setUint32(p + 18, e.compSize, true);
    view.setUint32(p + 22, e.uncompSize, true);
    view.setUint16(p + 26, e.nameBytes.byteLength, true);
    view.setUint16(p + 28, 0, true); // extra length
    p += 30;
    out.set(e.nameBytes, p);
    p += e.nameBytes.byteLength;
    out.set(e.compressed, p);
  }

  // Central directory
  let cdPos = cdStart;
  for (const e of entries) {
    view.setUint32(cdPos, SIG_CDH, true);
    view.setUint16(cdPos + 4, 20, true); // version made by
    view.setUint16(cdPos + 6, 20, true); // version needed
    view.setUint16(cdPos + 8, FLAG_UTF8, true);
    view.setUint16(cdPos + 10, e.method, true);
    view.setUint16(cdPos + 12, e.dosTime, true);
    view.setUint16(cdPos + 14, e.dosDate, true);
    view.setUint32(cdPos + 16, e.crc, true);
    view.setUint32(cdPos + 20, e.compSize, true);
    view.setUint32(cdPos + 24, e.uncompSize, true);
    view.setUint16(cdPos + 28, e.nameBytes.byteLength, true);
    view.setUint16(cdPos + 30, 0, true); // extra
    view.setUint16(cdPos + 32, 0, true); // comment
    view.setUint16(cdPos + 34, 0, true); // disk start
    view.setUint16(cdPos + 36, 0, true); // internal attr
    view.setUint32(cdPos + 38, 0, true); // external attr
    view.setUint32(cdPos + 42, e.localOffset, true);
    cdPos += 46;
    out.set(e.nameBytes, cdPos);
    cdPos += e.nameBytes.byteLength;
  }

  // EOCD
  view.setUint32(cdPos, SIG_EOCD, true);
  view.setUint16(cdPos + 4, 0, true);
  view.setUint16(cdPos + 6, 0, true);
  view.setUint16(cdPos + 8, entries.length, true);
  view.setUint16(cdPos + 10, entries.length, true);
  view.setUint32(cdPos + 12, cdSize, true);
  view.setUint32(cdPos + 16, cdStart, true);
  view.setUint16(cdPos + 20, 0, true);

  return out;
}

export interface SignedZipResult {
  readonly zipBytes: Uint8Array;
  readonly envelope: Envelope;
  readonly envelopeBytes: Uint8Array;
}

/**
 * Packages one or more files into a signed ZIP archive containing every payload file
 * at its manifest path plus `META-INF/signature.fcsig.json`.
 */
export async function createSignedZip(
  signers: readonly SigningKey[],
  files: readonly FileInput[],
  opts: SignOptions,
): Promise<Result<SignedZipResult, VerificationError>> {
  if (files.length === 0) {
    return err(verificationError(VerificationReason.MALFORMED, "at least one file is required"));
  }
  const modDate = resolveDate(opts.issuedAt);
  const dos = modDate ? dateToDos(modDate) : { time: 0, date: 0x0021 };

  const seen = new Set<string>();
  const digests: FileDigest[] = [];
  const entries: ZipWriteEntry[] = [];

  for (const f of files) {
    const pathRes = validatePath(f.path);
    if (!pathRes.ok) return pathRes;
    if (seen.has(f.path)) {
      return err(verificationError(VerificationReason.MALFORMED, `duplicate path "${f.path}"`));
    }
    seen.add(f.path);

    let plain: Uint8Array;
    try {
      plain = await readAllBytes(f.data);
    } catch (e) {
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `read entry "${f.path}": ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
    const s256 = createHash("sha256").update(plain).digest();
    const s512 = createHash("sha512").update(plain).digest();
    digests.push({
      path: f.path,
      sha256: encodeBase64Url(new Uint8Array(s256.buffer, s256.byteOffset, s256.byteLength)),
      sha512: encodeBase64Url(new Uint8Array(s512.buffer, s512.byteOffset, s512.byteLength)),
      sizeBytes: plain.byteLength,
      ...(f.contentType !== undefined && f.contentType.length > 0
        ? { contentType: f.contentType }
        : {}),
    });

    const compressedBuf = deflateRawSync(plain);
    const compressed = new Uint8Array(
      compressedBuf.buffer,
      compressedBuf.byteOffset,
      compressedBuf.byteLength,
    );
    entries.push({
      nameBytes: UTF8_ENCODER.encode(f.path),
      compressed,
      crc: crc32(plain),
      compSize: compressed.byteLength,
      uncompSize: plain.byteLength,
      method: METHOD_DEFLATE,
      dosTime: dos.time,
      dosDate: dos.date,
      localOffset: 0,
    });
  }

  const signedRes = signDigests(signers, digests, opts);
  if (!signedRes.ok) return signedRes;

  const envCompressedBuf = deflateRawSync(signedRes.value.bytes);
  const envCompressed = new Uint8Array(
    envCompressedBuf.buffer,
    envCompressedBuf.byteOffset,
    envCompressedBuf.byteLength,
  );
  entries.push({
    nameBytes: UTF8_ENCODER.encode(ZIP_MANIFEST_PATH),
    compressed: envCompressed,
    crc: crc32(signedRes.value.bytes),
    compSize: envCompressed.byteLength,
    uncompSize: signedRes.value.bytes.byteLength,
    method: METHOD_DEFLATE,
    dosTime: dos.time,
    dosDate: dos.date,
    localOffset: 0,
  });

  const archiveBytes = entries.reduce(
    (sum, e) => sum + 76 + 2 * e.nameBytes.byteLength + e.compSize,
    22,
  );
  if (
    entries.length >= 0xffff ||
    archiveBytes >= 0xffffffff ||
    entries.some((e) => e.uncompSize >= 0xffffffff)
  ) {
    // Larger archives need ZIP64 records, which this writer does not have.
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        "signed zip is limited to 65533 files and 4 GiB",
      ),
    );
  }
  const zipBytes = buildZipArchive(entries);
  return ok({
    zipBytes,
    envelope: signedRes.value.envelope,
    envelopeBytes: signedRes.value.bytes,
  });
}

interface ParsedZipEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compSize: number;
  readonly uncompSize: number;
  readonly localOffset: number;
  readonly isDir: boolean;
}

function isDirectoryMode(creator: number, externalAttr: number): boolean {
  switch (creator) {
    case 3: // Unix
    case 19: // macOS
      return ((externalAttr >>> 16) & 0xf000) === 0x4000;
    case 0: // FAT
    case 11: // NTFS
    case 14: // VFAT
      return (externalAttr & 0x10) !== 0;
    default:
      return false;
  }
}

function parseZipEntries(zipBytes: Uint8Array): Result<ParsedZipEntry[], VerificationError> {
  const len = zipBytes.byteLength;
  if (len < 22) {
    return err(verificationError(VerificationReason.MALFORMED, "open zip: truncated archive"));
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);

  // Locate EOCD
  const minPos = Math.max(0, len - 22 - 65535);
  let eocdPos = -1;
  for (let p = len - 22; p >= minPos; p--) {
    if (view.getUint32(p, true) === SIG_EOCD) {
      const commentLen = view.getUint16(p + 20, true);
      if (p + 22 + commentLen === len) {
        eocdPos = p;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    return err(
      verificationError(VerificationReason.MALFORMED, "open zip: missing end of central directory"),
    );
  }

  let entryCount = view.getUint16(eocdPos + 10, true);
  let cdSize = view.getUint32(eocdPos + 12, true);
  let cdOffset = view.getUint32(eocdPos + 16, true);

  // ZIP64 EOCD support
  if (
    (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdPos >= 20 &&
    view.getUint32(eocdPos - 20, true) === SIG_ZIP64_EOCD_LOC
  ) {
    const z64Off = Number(view.getBigUint64(eocdPos - 12, true));
    if (z64Off < 0 || z64Off + 56 > len || view.getUint32(z64Off, true) !== SIG_ZIP64_EOCD) {
      return err(
        verificationError(VerificationReason.MALFORMED, "open zip: invalid ZIP64 EOCD"),
      );
    }
    entryCount = Number(view.getBigUint64(z64Off + 32, true));
    cdSize = Number(view.getBigUint64(z64Off + 40, true));
    cdOffset = Number(view.getBigUint64(z64Off + 48, true));
  }

  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > len) {
    return err(
      verificationError(VerificationReason.MALFORMED, "open zip: central directory out of bounds"),
    );
  }

  const entries: ParsedZipEntry[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdEnd) {
      return err(
        verificationError(VerificationReason.MALFORMED, "open zip: truncated central directory"),
      );
    }
    if (view.getUint32(pos, true) !== SIG_CDH) {
      return err(
        verificationError(VerificationReason.MALFORMED, "open zip: bad central directory header"),
      );
    }
    const versionMadeBy = view.getUint16(pos + 4, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    let compSize = view.getUint32(pos + 20, true);
    let uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const externalAttr = view.getUint32(pos + 38, true);
    let localOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const nextPos = extraStart + extraLen + commentLen;
    if (nextPos > cdEnd) {
      return err(
        verificationError(VerificationReason.MALFORMED, "open zip: truncated central entry"),
      );
    }

    const name = ENTRY_NAME_DECODER.decode(zipBytes.subarray(nameStart, extraStart));

    // Parse ZIP64 extra field (0x0001) if needed
    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      let ep = extraStart;
      const epEnd = extraStart + extraLen;
      while (ep + 4 <= epEnd) {
        const headerId = view.getUint16(ep, true);
        const dataSize = view.getUint16(ep + 2, true);
        ep += 4;
        if (ep + dataSize > epEnd) break;
        if (headerId === 0x0001) {
          let z = ep;
          if (uncompSize === 0xffffffff && z + 8 <= ep + dataSize) {
            uncompSize = Number(view.getBigUint64(z, true));
            z += 8;
          }
          if (compSize === 0xffffffff && z + 8 <= ep + dataSize) {
            compSize = Number(view.getBigUint64(z, true));
            z += 8;
          }
          if (localOffset === 0xffffffff && z + 8 <= ep + dataSize) {
            localOffset = Number(view.getBigUint64(z, true));
          }
          break;
        }
        ep += dataSize;
      }
    }

    const isDir = name.endsWith("/") || isDirectoryMode(versionMadeBy >>> 8, externalAttr);

    entries.push({ name, method, crc, compSize, uncompSize, localOffset, isDir });
    pos = nextPos;
  }

  return ok(entries);
}

function extractZipEntry(
  zipBytes: Uint8Array,
  entry: ParsedZipEntry,
  maxBytes: number,
  overflowReason: VerificationReason,
): Result<Uint8Array, VerificationError> {
  const len = zipBytes.byteLength;
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const off = entry.localOffset;
  if (off < 0 || off + 30 > len || view.getUint32(off, true) !== SIG_LFH) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `open zip entry "${entry.name}": invalid local file header`,
      ),
    );
  }
  const nameLen = view.getUint16(off + 26, true);
  const extraLen = view.getUint16(off + 28, true);
  const dataStart = off + 30 + nameLen + extraLen;
  if (dataStart + entry.compSize > len) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `open zip entry "${entry.name}": compressed data out of bounds`,
      ),
    );
  }
  const compressed = zipBytes.subarray(dataStart, dataStart + entry.compSize);

  let plain: Uint8Array;
  if (entry.method === METHOD_STORE) {
    if (compressed.byteLength > maxBytes) {
      return err(
        verificationError(
          overflowReason,
          `zip entry "${entry.name}" exceeds ${maxBytes} bytes`,
        ),
      );
    }
    plain = compressed;
  } else if (entry.method === METHOD_DEFLATE) {
    try {
      // Zero is not a valid limit, so an empty file is inflated with room for one byte; the
      // caller compares the exact size.
      const buf = inflateRawSync(compressed, {
        maxOutputLength: Math.min(Math.max(maxBytes, 1), bufferConstants.MAX_LENGTH),
      });
      plain = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        return err(
          verificationError(
            overflowReason,
            `zip entry "${entry.name}" exceeds ${maxBytes} bytes`,
          ),
        );
      }
      return err(
        verificationError(
          VerificationReason.MALFORMED,
          `inflate zip entry "${entry.name}": ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
  } else {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `unsupported zip compression method ${entry.method} for "${entry.name}"`,
      ),
    );
  }

  if (crc32(plain) !== entry.crc) {
    return err(
      verificationError(
        VerificationReason.MALFORMED,
        `zip entry "${entry.name}" CRC-32 mismatch`,
      ),
    );
  }
  return ok(plain);
}

/**
 * Verifies a signed ZIP bundle:
 * 1. Locates `META-INF/signature.fcsig.json` (must appear exactly once, `<= MAX_ENVELOPE_BYTES`).
 * 2. Verifies its signatures, policy, and payload claims.
 * 3. Rejects any duplicate entry, directory entry, unsafe path, missing listed entry, or extra unsigned entry.
 * 4. Verifies every payload entry's exact size, SHA-256, and SHA-512 with zip-bomb bounds.
 */
export async function verifySignedZip(
  zipBytes: Uint8Array,
  keys: KeySource | null | undefined,
  opts: VerifyOptions = {},
): Promise<Result<VerifiedManifest, VerificationError>> {
  const parsedRes = parseZipEntries(zipBytes);
  if (!parsedRes.ok) return parsedRes;

  let manifestEntry: ParsedZipEntry | null = null;
  const entries = new Map<string, ParsedZipEntry>();

  for (const zf of parsedRes.value) {
    if (zf.name === ZIP_MANIFEST_PATH) {
      if (manifestEntry !== null) {
        return err(
          verificationError(VerificationReason.MALFORMED, "duplicate manifest entry in zip"),
        );
      }
      manifestEntry = zf;
      continue;
    }
    if (zf.isDir) {
      return err(
        verificationError(
          VerificationReason.UNEXPECTED_FILE,
          `unexpected directory entry "${zf.name}" in signed zip`,
        ),
      );
    }
    const pathRes = validatePath(zf.name);
    if (!pathRes.ok) return pathRes;
    if (entries.has(zf.name)) {
      return err(
        verificationError(VerificationReason.MALFORMED, `duplicate zip entry "${zf.name}"`),
      );
    }
    entries.set(zf.name, zf);
  }

  if (manifestEntry === null) {
    return err(
      verificationError(VerificationReason.FILE_MISSING, `zip missing ${ZIP_MANIFEST_PATH}`),
    );
  }

  const manifestBytesRes = extractZipEntry(
    zipBytes,
    manifestEntry,
    MAX_ENVELOPE_BYTES,
    VerificationReason.ENVELOPE_TOO_LARGE,
  );
  if (!manifestBytesRes.ok) return manifestBytesRes;

  const vmRes = await verifyEnvelope(keys, manifestBytesRes.value, opts);
  if (!vmRes.ok) return vmRes;
  const vm = vmRes.value;

  // Exact bijection check
  const manifestPaths = new Set(vm.payload.files.map((f) => f.path));
  if (entries.size !== vm.payload.files.length) {
    for (const name of entries.keys()) {
      if (!manifestPaths.has(name)) {
        return err(
          verificationError(
            VerificationReason.UNEXPECTED_FILE,
            `unsigned entry "${name}" present in zip`,
          ),
        );
      }
    }
    return err(
      verificationError(
        VerificationReason.FILE_MISSING,
        `zip has ${entries.size} files, manifest lists ${vm.payload.files.length}`,
      ),
    );
  }

  for (const fd of vm.payload.files) {
    const zf = entries.get(fd.path);
    if (!zf) {
      return err(
        verificationError(
          VerificationReason.FILE_MISSING,
          `manifest file "${fd.path}" missing from zip`,
        ),
      );
    }
    const plainRes = extractZipEntry(
      zipBytes,
      zf,
      fd.sizeBytes,
      VerificationReason.SIZE_MISMATCH,
    );
    if (!plainRes.ok) return plainRes;
    const plain = plainRes.value;
    if (plain.byteLength !== fd.sizeBytes) {
      return err(
        verificationError(
          VerificationReason.SIZE_MISMATCH,
          `${fd.path}: got ${plain.byteLength} bytes, want ${fd.sizeBytes}`,
        ),
      );
    }
    const got256 = createHash("sha256").update(plain).digest();
    const got512 = createHash("sha512").update(plain).digest();
    const want256 = decodeBase64UrlCanonical(fd.sha256);
    const want512 = decodeBase64UrlCanonical(fd.sha512);
    if (!want256.ok || !want512.ok) {
      return err(verificationError(VerificationReason.MALFORMED, `${fd.path}: invalid digest`));
    }
    if (!timingSafeEqual(got256, want256.value) || !timingSafeEqual(got512, want512.value)) {
      return err(
        verificationError(
          VerificationReason.DIGEST_MISMATCH,
          `${fd.path}: content digest does not match signed manifest`,
        ),
      );
    }
  }

  return ok(vm);
}
