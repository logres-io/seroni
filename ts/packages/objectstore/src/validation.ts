import { err, ok, type Result } from "@seroni/core";
import {
  invalidArgumentError,
  printableKey,
  type ObjectStoreError,
} from "./errors.ts";

/** Module id for configuration and lifecycle registration. */
export const MODULE_ID = "object-stores";

/** Longest key allowed, in characters (contract section 2). */
export const MAX_KEY_LENGTH = 512;

/** Default maximum size of a whole-value put/get: 64 MiB (contract section 3). */
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** Default maximum size of a streamed write, write URL, or multipart upload: 5 GiB (contract section 11). */
export const DEFAULT_MAX_STREAM_BYTES = 5 * 1024 * 1024 * 1024;

/** Default content type when none is given (contract section 1). */
export const DEFAULT_CONTENT_TYPE = "application/octet-stream";

/** Longest content type allowed, in characters (contract section 1). */
export const MAX_CONTENT_TYPE_LENGTH = 255;

/** Default expiry of a signed URL: 15 minutes in ms (contract section 11). */
export const DEFAULT_URL_EXPIRY_MS = 15 * 60 * 1000;

/** Shortest expiry of a signed URL: 1 second in ms (contract section 11). */
export const MIN_URL_EXPIRY_MS = 1000;

/** Longest expiry of a signed URL: 7 days in ms (contract section 11). */
export const MAX_URL_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimum size of every multipart upload part except the last: 5 MiB (contract section 11). */
export const MIN_PART_BYTES = 5 * 1024 * 1024;

/** Highest part number in a multipart upload (contract section 11). */
export const MAX_PARTS = 10_000;

/** Maximum and default entries per listing page (contract section 15). */
export const MAX_LIST_LIMIT = 1000;

/** Longest download file name, in characters (contract section 12). */
export const MAX_DOWNLOAD_NAME_LENGTH = 255;

/** Longest multipart upload id, in characters (contract section 16). */
export const MAX_UPLOAD_ID_LENGTH = 1024;

/** Default base path of signed application routes (contract section 13.5). */
export const DEFAULT_SIGNED_PATH = "/object-stores";

/** Name of the background loop that aborts abandoned multipart uploads (contract section 16.3). */
export const UPLOAD_CLEANUP_LOOP = "object-stores-upload-cleanup";

/** Duration bounds (nanoseconds) for object-stores.uploads.max-age (1h to 168h, default 24h). */
export const DEFAULT_UPLOAD_MAX_AGE_NS = 24n * 3600n * 1_000_000_000n;
export const MIN_UPLOAD_MAX_AGE_NS = 3600n * 1_000_000_000n;
export const MAX_UPLOAD_MAX_AGE_NS = 168n * 3600n * 1_000_000_000n;

/** Duration bounds (nanoseconds) for object-stores.uploads.cleanup-interval (1m to 24h, default 1h). */
export const DEFAULT_UPLOAD_CLEANUP_INTERVAL_NS = 3600n * 1_000_000_000n;
export const MIN_UPLOAD_CLEANUP_INTERVAL_NS = 60n * 1_000_000_000n;
export const MAX_UPLOAD_CLEANUP_INTERVAL_NS = 24n * 3600n * 1_000_000_000n;

const STORE_NAME_RE = /^[a-z][a-z0-9-]*$/;
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export function isValidStoreName(name: string): boolean {
  return STORE_NAME_RE.test(name);
}

export function isValidBucketName(bucket: string): boolean {
  return BUCKET_NAME_RE.test(bucket);
}

/**
 * Validates an object store key (contract section 2 & conformance/objectstore/keys.json):
 * 1 to 512 ASCII characters; segments separated by a single '/';
 * each segment matches `[A-Za-z0-9][A-Za-z0-9._-]*`.
 */
export function checkKey(key: string): Result<void, ObjectStoreError> {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
    return err(
      invalidArgumentError(`key must be 1 to ${MAX_KEY_LENGTH} characters, was ${key.length}`),
    );
  }
  let start = true;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    const alnum =
      (c >= 97 && c <= 122) || // a-z
      (c >= 65 && c <= 90) || // A-Z
      (c >= 48 && c <= 57); // 0-9
    if (c === 47 && !start) {
      // '/'
      start = true;
    } else if (alnum) {
      start = false;
    } else if (!start && (c === 46 || c === 45 || c === 95)) {
      // '.', '-', '_'
    } else {
      return err(
        invalidArgumentError(
          `key '${printableKey(key)}' has an invalid segment; segments are letters, digits, '.', '-' and '_', starting with a letter or digit, separated by '/'`,
        ),
      );
    }
  }
  if (start) {
    return err(invalidArgumentError(`key '${printableKey(key)}' ends with '/'`));
  }
  return ok(undefined);
}

/**
 * Returns true if byte code is a valid RFC 2045/7230 token character (matching Go's mime.isTokenChar).
 */
function isTokenChar(c: number): boolean {
  if (c <= 0x20 || c >= 0x7f) return false;
  // Tspecials per RFC 2045: ( ) < > @ , ; : \ " / [ ] ? =
  switch (c) {
    case 40: // (
    case 41: // )
    case 60: // <
    case 62: // >
    case 64: // @
    case 44: // ,
    case 59: // ;
    case 58: // :
    case 92: // \
    case 34: // "
    case 47: // /
    case 91: // [
    case 93: // ]
    case 63: // ?
    case 61: // =
      return false;
    default:
      return true;
  }
}

function isToken(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    if (!isTokenChar(s.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Validates a content type (contract section 1):
 * - empty string (or undefined) is valid and defaults to `application/octet-stream`
 * - at most 255 printable ASCII characters (0x20..0x7e)
 * - RFC 2045 media type matching Go's `mime.ParseMediaType` rules:
 *   `type[/subtype][; name=value]*` with token or quoted-string parameter values,
 *   no duplicate parameters with different values.
 */
export function checkContentType(ct: string): Result<void, ObjectStoreError> {
  if (ct.length === 0) {
    return ok(undefined);
  }
  if (ct.length > MAX_CONTENT_TYPE_LENGTH) {
    return err(
      invalidArgumentError(
        `a content type is at most ${MAX_CONTENT_TYPE_LENGTH} characters, was ${ct.length}`,
      ),
    );
  }
  for (let i = 0; i < ct.length; i++) {
    const c = ct.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {
      return err(invalidArgumentError("a content type is printable ASCII"));
    }
  }

  // Parse base media type before first ';'
  const semiIdx = ct.indexOf(";");
  const baseRaw = (semiIdx >= 0 ? ct.slice(0, semiIdx) : ct).trim();
  if (baseRaw.length === 0) {
    return err(invalidArgumentError(`'${ct}' is not a media type`));
  }

  const slashIdx = baseRaw.indexOf("/");
  if (slashIdx < 0) {
    if (!isToken(baseRaw)) {
      return err(invalidArgumentError(`'${ct}' is not a media type`));
    }
  } else {
    const major = baseRaw.slice(0, slashIdx).trim();
    const minor = baseRaw.slice(slashIdx + 1).trim();
    if (!isToken(major) || !isToken(minor)) {
      return err(invalidArgumentError(`'${ct}' is not a media type`));
    }
  }

  if (semiIdx < 0) {
    return ok(undefined);
  }

  // Parse parameters following Go's mime.ParseMediaType behavior
  const params = new Map<string, string>();
  let pos = semiIdx;
  while (pos < ct.length) {
    // Skip leading whitespace before ';'
    while (pos < ct.length && ct.charCodeAt(pos) === 32) pos++;
    if (pos >= ct.length) break;
    if (ct.charCodeAt(pos) !== 59) {
      return err(invalidArgumentError(`'${ct}' is not a media type`));
    }
    pos++; // consume ';'

    // Skip spaces after ';'
    while (pos < ct.length && ct.charCodeAt(pos) === 32) pos++;
    if (pos >= ct.length) {
      // Trailing ';' is rejected by Go's mime.ParseMediaType when empty param? Actually Go stops if rest is whitespace after ';'
      // Let's check: Go's consumeMediaParam returns ("", "", rest) if rest is empty -> loop breaks.
      // Wait: in Go `mime.ParseMediaType("text/plain;")` succeeds, `mime.ParseMediaType("image/jpeg; charset")` fails (no '=').
      break;
    }

    // Read parameter name (token)
    const nameStart = pos;
    while (pos < ct.length && isTokenChar(ct.charCodeAt(pos))) pos++;
    const paramName = ct.slice(nameStart, pos).toLowerCase();
    if (paramName.length === 0) {
      return err(invalidArgumentError(`'${ct}' is not a media type`));
    }

    // Must be '=' immediately (Go allows no space before '=', or wait: Go skips no space before '='; RFC 2045 has no space around '=')
    if (pos >= ct.length || ct.charCodeAt(pos) !== 61) {
      return err(invalidArgumentError(`'${ct}' is not a media type`));
    }
    pos++; // consume '='

    if (pos >= ct.length) {
      return err(invalidArgumentError(`'${ct}' is not a media type`));
    }

    let paramValue: string;
    if (ct.charCodeAt(pos) === 34) {
      // Quoted string
      pos++; // consume opening '"'
      let buf = "";
      let closed = false;
      while (pos < ct.length) {
        const ch = ct.charCodeAt(pos);
        if (ch === 34) {
          pos++;
          closed = true;
          break;
        }
        if (ch === 92) {
          // backslash escape
          if (pos + 1 >= ct.length) {
            return err(invalidArgumentError(`'${ct}' is not a media type`));
          }
          buf += ct[pos + 1]!;
          pos += 2;
        } else {
          buf += ct[pos]!;
          pos++;
        }
      }
      if (!closed) {
        return err(invalidArgumentError(`'${ct}' is not a media type`));
      }
      paramValue = buf;
    } else {
      // Token value
      const valStart = pos;
      while (pos < ct.length && isTokenChar(ct.charCodeAt(pos))) pos++;
      paramValue = ct.slice(valStart, pos);
      if (paramValue.length === 0) {
        return err(invalidArgumentError(`'${ct}' is not a media type`));
      }
    }

    // Skip trailing spaces after value
    while (pos < ct.length && ct.charCodeAt(pos) === 32) pos++;
    if (pos < ct.length && ct.charCodeAt(pos) !== 59) {
      return err(invalidArgumentError(`'${ct}' is not a media type`));
    }

    const prev = params.get(paramName);
    if (prev !== undefined && prev !== paramValue) {
      return err(invalidArgumentError(`'${ct}' has duplicate media type parameter '${paramName}'`));
    }
    params.set(paramName, paramValue);
  }

  return ok(undefined);
}

/** Returns `ct`, or `DEFAULT_CONTENT_TYPE` when empty or undefined. */
export function contentTypeOrDefault(ct?: string): string {
  return ct && ct.length > 0 ? ct : DEFAULT_CONTENT_TYPE;
}

/** Validates a whole-value byte length against the store's `maxBytes`. */
export function checkSize(n: number, maxBytes: number): Result<void, ObjectStoreError> {
  if (n > maxBytes) {
    return err(
      invalidArgumentError(`content is ${n} bytes, over the store's limit of ${maxBytes}`),
    );
  }
  return ok(undefined);
}

/** Validates a stream/upload byte length against the store's `maxStreamBytes`. */
export function checkStreamSize(n: number, maxStreamBytes: number): Result<void, ObjectStoreError> {
  if (n > maxStreamBytes) {
    return err(
      invalidArgumentError(
        `content is ${n} bytes, over the store's stream limit of ${maxStreamBytes}`,
      ),
    );
  }
  return ok(undefined);
}

/**
 * Validates a download file name (contract section 12):
 * empty (none) or a single key segment (no '/') of at most 255 characters.
 */
export function checkDownloadName(name: string): Result<void, ObjectStoreError> {
  if (name.length === 0) {
    return ok(undefined);
  }
  if (name.length > MAX_DOWNLOAD_NAME_LENGTH || name.includes("/") || !checkKey(name).ok) {
    return err(
      invalidArgumentError(
        `a download name is letters, digits, '.', '-' and '_', starting with a letter or digit, at most ${MAX_DOWNLOAD_NAME_LENGTH} characters: '${printableKey(name)}'`,
      ),
    );
  }
  return ok(undefined);
}

/**
 * Validates a listing prefix (contract section 15):
 * empty (every key), or a valid key optionally followed by one '/'.
 */
export function checkPrefix(prefix: string): Result<void, ObjectStoreError> {
  if (prefix.length === 0) {
    return ok(undefined);
  }
  const stripped = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (!checkKey(stripped).ok) {
    return err(
      invalidArgumentError(
        `a listing prefix is empty, or a key optionally followed by '/': '${printableKey(prefix)}'`,
      ),
    );
  }
  return ok(undefined);
}

/**
 * Validates a signed URL expiry in milliseconds (contract section 11):
 * 0 or undefined -> DEFAULT_URL_EXPIRY_MS (15m), otherwise [1s, 7d].
 */
export function checkExpiryMs(expiresMs?: number): Result<number, ObjectStoreError> {
  if (expiresMs === undefined || expiresMs === 0) {
    return ok(DEFAULT_URL_EXPIRY_MS);
  }
  if (!Number.isFinite(expiresMs) || expiresMs < MIN_URL_EXPIRY_MS || expiresMs > MAX_URL_EXPIRY_MS) {
    return err(
      invalidArgumentError(
        `a signed URL expires after ${MIN_URL_EXPIRY_MS}ms to ${MAX_URL_EXPIRY_MS}ms, was ${expiresMs}ms`,
      ),
    );
  }
  return ok(expiresMs);
}

/** Validates a multipart upload's key and opaque ID (1..1024 printable ASCII without spaces). */
export function checkUpload(upload: { readonly key: string; readonly id: string }): Result<void, ObjectStoreError> {
  const k = checkKey(upload.key);
  if (!k.ok) return k;
  if (upload.id.length === 0 || upload.id.length > MAX_UPLOAD_ID_LENGTH) {
    return err(
      invalidArgumentError(`an upload id is 1 to ${MAX_UPLOAD_ID_LENGTH} characters`),
    );
  }
  for (let i = 0; i < upload.id.length; i++) {
    const c = upload.id.charCodeAt(i);
    if (c <= 0x20 || c > 0x7e) {
      return err(invalidArgumentError("an upload id is printable ASCII without spaces"));
    }
  }
  return ok(undefined);
}

/** Validates part arguments for presignPart / writePart. */
export function checkPartArgs(
  upload: { readonly key: string; readonly id: string },
  partNumber: number,
  size: number,
): Result<void, ObjectStoreError> {
  const u = checkUpload(upload);
  if (!u.ok) return u;
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
    return err(
      invalidArgumentError(`a part number is 1 to ${MAX_PARTS}, was ${partNumber}`),
    );
  }
  if (!Number.isInteger(size) || size < 1) {
    return err(
      invalidArgumentError(`a part states its exact size, at least 1 byte, was ${size}`),
    );
  }
  return ok(undefined);
}

/** Strips surrounding whitespace and double quotes from an ETag for driver comparison. */
export function bareETag(tag: string): string {
  const trimmed = tag.trim();
  let start = 0;
  let end = trimmed.length;
  while (start < end && trimmed.charCodeAt(start) === 34) start++;
  while (end > start && trimmed.charCodeAt(end - 1) === 34) end--;
  return trimmed.slice(start, end);
}

/**
 * Validates the requested parts list shape (non-empty, part numbers 1..10000, strictly ascending,
 * non-empty tags).
 */
export function checkPartsList(
  parts: readonly { readonly number: number; readonly etag: string }[],
): Result<void, ObjectStoreError> {
  if (parts.length === 0) {
    return err(invalidArgumentError("an upload is completed with at least one part"));
  }
  let last = 0;
  for (const p of parts) {
    if (!Number.isInteger(p.number) || p.number < 1 || p.number > MAX_PARTS) {
      return err(
        invalidArgumentError(`a part number is 1 to ${MAX_PARTS}, was ${p.number}`),
      );
    }
    if (p.number <= last) {
      return err(
        invalidArgumentError(
          `parts are given in ascending order of number, each once (part ${p.number} after part ${last})`,
        ),
      );
    }
    if (bareETag(p.etag).length === 0) {
      return err(invalidArgumentError(`part ${p.number} has no tag`));
    }
    last = p.number;
  }
  return ok(undefined);
}

/**
 * Validates requested parts against stored parts at completion (contract section 16):
 * every part exists, tag matches via `bareETag`, and every part except the last is >= 5 MiB.
 * Returns total byte size.
 */
export function checkParts(
  parts: readonly { readonly number: number; readonly etag: string }[],
  lookup: (partNumber: number) => { readonly size: number; readonly etag: string } | undefined,
): Result<number, ObjectStoreError> {
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const stored = lookup(p.number);
    if (!stored) {
      return err(invalidArgumentError(`part ${p.number} was never written`));
    }
    if (bareETag(stored.etag) !== bareETag(p.etag)) {
      return err(
        invalidArgumentError(
          `the tag of part ${p.number} does not match the part that is stored`,
        ),
      );
    }
    if (i < parts.length - 1 && stored.size < MIN_PART_BYTES) {
      return err(
        invalidArgumentError(
          `part ${p.number} is ${stored.size} bytes; every part but the last is at least ${MIN_PART_BYTES}`,
        ),
      );
    }
    total += stored.size;
  }
  return ok(total);
}
