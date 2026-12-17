import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  err,
  instantToMillis,
  ok,
  utcMillis,
  type ClientId,
  type Clock,
  type EnvironmentPort,
  type Instant,
  type Result,
  type Secret,
} from "@seroni/core";
import type { SecretResolver } from "@seroni/secrets";

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface AwsCredentialsInput {
  readonly accessKeyId: string;
  readonly secretAccessKey: string | Secret;
  readonly sessionToken?: string | Secret;
}

export type AwsCredentialsProvider = () => Promise<Result<AwsCredentials, string>> | Result<AwsCredentials, string>;

export function normalizeCredentials(input: AwsCredentialsInput): AwsCredentials {
  const secretAccessKey =
    typeof input.secretAccessKey === "string"
      ? input.secretAccessKey
      : input.secretAccessKey.reveal();
  const sessionToken =
    input.sessionToken === undefined
      ? undefined
      : typeof input.sessionToken === "string"
        ? input.sessionToken
        : input.sessionToken.reveal();
  return {
    accessKeyId: input.accessKeyId,
    secretAccessKey,
    ...(sessionToken !== undefined && sessionToken.length > 0 ? { sessionToken } : {}),
  };
}

/** Reads AWS credentials from `EnvironmentPort` (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`). */
export function envCredentialsProvider(env: EnvironmentPort): AwsCredentialsProvider {
  return () => {
    const accessKeyId = env.get("AWS_ACCESS_KEY_ID")?.trim();
    const secretAccessKey = env.get("AWS_SECRET_ACCESS_KEY")?.trim();
    const sessionToken = env.get("AWS_SESSION_TOKEN")?.trim();
    if (!accessKeyId || !secretAccessKey) {
      return err(
        "AWS credentials not found (set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or provide credentials)",
      );
    }
    return ok({
      accessKeyId,
      secretAccessKey,
      ...(sessionToken && sessionToken.length > 0 ? { sessionToken } : {}),
    });
  };
}

/**
 * Creates an `AwsCredentialsProvider` backed by `@seroni/secrets` `SecretResolver`.
 */
export function secretStoreCredentialsProvider(
  resolver: SecretResolver,
  client: ClientId,
  refs: {
    readonly accessKeyIdRef: string;
    readonly secretAccessKeyRef: string;
    readonly sessionTokenRef?: string;
  },
): AwsCredentialsProvider {
  return async () => {
    const akRes = await resolver.require(client, refs.accessKeyIdRef);
    if (!akRes.ok) {
      return err(`failed to resolve S3 access key secret: ${akRes.error.message}`);
    }
    const skRes = await resolver.require(client, refs.secretAccessKeyRef);
    if (!skRes.ok) {
      return err(`failed to resolve S3 secret key secret: ${skRes.error.message}`);
    }
    let sessionToken: string | undefined;
    if (refs.sessionTokenRef !== undefined) {
      const stRes = await resolver.resolve(client, refs.sessionTokenRef);
      if (!stRes.ok) {
        return err(`failed to resolve S3 session token secret: ${stRes.error.message}`);
      }
      if (stRes.value.kind === "found") {
        sessionToken = stRes.value.value.reveal();
      }
    }
    return ok({
      accessKeyId: akRes.value.reveal(),
      secretAccessKey: skRes.value.reveal(),
      ...(sessionToken !== undefined && sessionToken.length > 0 ? { sessionToken } : {}),
    });
  };
}

const UTF8_ENCODER = new TextEncoder();

/**
 * RFC 3986 percent-encoding as required by AWS Signature Version 4.
 * Encodes all UTF-8 bytes except unreserved `A-Z a-z 0-9 - _ . ~`.
 */
export function encodeSigV4(input: string): string {
  const bytes = UTF8_ENCODER.encode(input);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d ||
      b === 0x5f ||
      b === 0x2e ||
      b === 0x7e
    ) {
      out += String.fromCharCode(b);
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** Encodes an S3 URI path, preserving `/` separators while SigV4-encoding each segment. */
export function encodeS3Path(rawPath: string): string {
  const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return normalized
    .split("/")
    .map((seg) => encodeSigV4(seg))
    .join("/");
}

/** Formats an `Instant` as AWS `amzDate` (`YYYYMMDDTHHMMSSZ`) and `dateStamp` (`YYYYMMDD`). */
export function formatAmzDate(instant: Instant): { readonly amzDate: string; readonly dateStamp: string } {
  const d = new Date(instantToMillis(instant));
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  const s = String(d.getUTCSeconds()).padStart(2, "0");
  const dateStamp = `${y}${m}${day}`;
  return {
    dateStamp,
    amzDate: `${dateStamp}T${h}${min}${s}Z`,
  };
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacBytes(key: string | Uint8Array, data: string): Uint8Array {
  return new Uint8Array(createHmac("sha256", key).update(data, "utf8").digest());
}

function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = "s3",
): Uint8Array {
  const kDate = hmacBytes(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacBytes(kDate, region);
  const kService = hmacBytes(kRegion, service);
  return hmacBytes(kService, "aws4_request");
}

function canonicalizeHeaders(
  headers: Readonly<Record<string, string>>,
): { readonly canonicalHeaders: string; readonly signedHeaders: string } {
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase().trim(), v.trim().replace(/\s+/g, " ")] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  let canonicalHeaders = "";
  const names: string[] = [];
  for (const [k, v] of entries) {
    canonicalHeaders += `${k}:${v}\n`;
    names.push(k);
  }
  return {
    canonicalHeaders,
    signedHeaders: names.join(";"),
  };
}

function canonicalizeQuery(params: ReadonlyArray<readonly [string, string]>): string {
  const encoded = params
    .map(([k, v]) => [encodeSigV4(k), encodeSigV4(v)] as const)
    .sort((a, b) => {
      if (a[0] < b[0]) return -1;
      if (a[0] > b[0]) return 1;
      if (a[1] < b[1]) return -1;
      if (a[1] > b[1]) return 1;
      return 0;
    });
  return encoded.map(([k, v]) => `${k}=${v}`).join("&");
}

export interface SignS3RequestInput {
  readonly method: string;
  readonly url: URL;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly payloadHash: string;
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly now: Instant;
  /** The AWS service the request is for (default `s3`; `sts` for a role). */
  readonly service?: string;
}

export interface SignedS3Request {
  readonly url: string;
  readonly headers: Record<string, string>;
}

/**
 * Signs an S3 HTTP request using AWS Signature Version 4 in the `Authorization` header.
 */
export function signS3Request(input: SignS3RequestInput): SignedS3Request {
  const method = input.method.toUpperCase();
  const { amzDate, dateStamp } = formatAmzDate(input.now);
  const service = input.service ?? "s3";
  const scope = `${dateStamp}/${input.region}/${service}/aws4_request`;

  const host = input.url.host;
  const headersToSign: Record<string, string> = {
    host,
    "x-amz-content-sha256": input.payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.credentials.sessionToken) {
    headersToSign["x-amz-security-token"] = input.credentials.sessionToken;
  }
  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      headersToSign[k.toLowerCase()] = v;
    }
  }

  const canonicalUri = encodeS3Path(decodeURIComponent(input.url.pathname));
  const queryPairs: Array<readonly [string, string]> = input.query
    ? [...input.query]
    : [...input.url.searchParams.entries()];
  const canonicalQuery = canonicalizeQuery(queryPairs);
  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headersToSign);

  const canonicalRequest =
    `${method}\n` +
    `${canonicalUri}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeaders}\n` +
    `${input.payloadHash}`;

  const stringToSign =
    `AWS4-HMAC-SHA256\n` +
    `${amzDate}\n` +
    `${scope}\n` +
    `${sha256Hex(canonicalRequest)}`;

  const signingKey = deriveSigningKey(
    input.credentials.secretAccessKey,
    dateStamp,
    input.region,
    service,
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headersToSign)) {
    if (k !== "host") {
      outHeaders[k] = v;
    }
  }
  outHeaders["authorization"] = authorization;

  const finalUrl = `${input.url.origin}${canonicalUri}${canonicalQuery.length > 0 ? `?${canonicalQuery}` : ""}`;
  return { url: finalUrl, headers: outHeaders };
}

export interface PresignS3UrlInput {
  readonly method: "GET" | "PUT";
  readonly url: URL;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly headersToSign?: Readonly<Record<string, string>>;
  readonly expiresSeconds: number;
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly now: Instant;
}

/**
 * Generates an AWS Signature Version 4 presigned S3 URL (query-string authentication).
 */
export function presignS3Url(input: PresignS3UrlInput): {
  readonly url: string;
  readonly signedHeaders: readonly string[];
} {
  const method = input.method;
  const { amzDate, dateStamp } = formatAmzDate(input.now);
  const scope = `${dateStamp}/${input.region}/s3/aws4_request`;

  const headersMap: Record<string, string> = {
    host: input.url.host,
  };
  if (input.headersToSign) {
    for (const [k, v] of Object.entries(input.headersToSign)) {
      headersMap[k.toLowerCase()] = v;
    }
  }
  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headersMap);

  const queryPairs: Array<readonly [string, string]> = input.query
    ? [...input.query]
    : [...input.url.searchParams.entries()];

  queryPairs.push(
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${input.credentials.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(Math.trunc(input.expiresSeconds))],
    ["X-Amz-SignedHeaders", signedHeaders],
  );
  if (input.credentials.sessionToken) {
    queryPairs.push(["X-Amz-Security-Token", input.credentials.sessionToken]);
  }

  const canonicalUri = encodeS3Path(decodeURIComponent(input.url.pathname));
  const canonicalQuery = canonicalizeQuery(queryPairs);

  const canonicalRequest =
    `${method}\n` +
    `${canonicalUri}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeaders}\n` +
    `UNSIGNED-PAYLOAD`;

  const stringToSign =
    `AWS4-HMAC-SHA256\n` +
    `${amzDate}\n` +
    `${scope}\n` +
    `${sha256Hex(canonicalRequest)}`;

  const signingKey = deriveSigningKey(input.credentials.secretAccessKey, dateStamp, input.region);
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  const finalQuery = `${canonicalQuery}&X-Amz-Signature=${signature}`;
  const finalUrl = `${input.url.origin}${canonicalUri}?${finalQuery}`;
  return {
    url: finalUrl,
    signedHeaders: signedHeaders.split(";"),
  };
}

/**
 * Parses an AWS `X-Amz-Date` (`YYYYMMDDTHHMMSSZ`) into epoch milliseconds.
 */
export function parseAmzDate(amzDate: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
  if (!m) return undefined;
  return utcMillis(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  );
}

/**
 * Verifies an incoming AWS SigV4 presigned S3 request (useful for in-process mock S3 servers
 * and tests). Returns `undefined` if valid, or an S3 error code string if invalid/expired.
 */
export function verifyPresignedS3Request(opts: {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly clock: Clock;
}): string | undefined {
  const q = opts.url.searchParams;
  const algorithm = q.get("X-Amz-Algorithm");
  const credential = q.get("X-Amz-Credential");
  const amzDate = q.get("X-Amz-Date");
  const expiresRaw = q.get("X-Amz-Expires");
  const signedHeadersStr = q.get("X-Amz-SignedHeaders");
  const signature = q.get("X-Amz-Signature");

  if (
    algorithm !== "AWS4-HMAC-SHA256" ||
    !credential ||
    !amzDate ||
    !expiresRaw ||
    !signedHeadersStr ||
    !signature
  ) {
    return "AuthorizationQueryParametersError";
  }

  const signedAtMs = parseAmzDate(amzDate);
  const expiresSec = Number(expiresRaw);
  if (signedAtMs === undefined || !Number.isInteger(expiresSec) || expiresSec < 1) {
    return "AuthorizationQueryParametersError";
  }

  if (instantToMillis(opts.clock.now()) >= signedAtMs + expiresSec * 1000) {
    return "AccessDenied";
  }

  const credParts = credential.split("/");
  if (credParts.length !== 5 || credParts[0] !== opts.credentials.accessKeyId) {
    return "InvalidAccessKeyId";
  }
  const dateStamp = credParts[1]!;
  const credRegion = credParts[2]!;
  if (credRegion !== opts.region || credParts[3] !== "s3" || credParts[4] !== "aws4_request") {
    return "SignatureDoesNotMatch";
  }

  const signedHeaderNames = signedHeadersStr.split(";").filter((s) => s.length > 0);
  const headersMap: Record<string, string> = {};
  for (const name of signedHeaderNames) {
    const lower = name.toLowerCase();
    if (lower === "host") {
      headersMap["host"] = opts.headers["host"] ?? opts.url.host;
    } else {
      const val = opts.headers[lower];
      if (val === undefined) {
        return "SignatureDoesNotMatch";
      }
      headersMap[lower] = val;
    }
  }

  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headersMap);
  const queryPairs: Array<readonly [string, string]> = [];
  for (const [k, v] of q.entries()) {
    if (k === "X-Amz-Signature") continue;
    queryPairs.push([k, v]);
  }
  const canonicalUri = encodeS3Path(decodeURIComponent(opts.url.pathname));
  const canonicalQuery = canonicalizeQuery(queryPairs);

  const canonicalRequest =
    `${opts.method.toUpperCase()}\n` +
    `${canonicalUri}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeaders}\n` +
    `UNSIGNED-PAYLOAD`;

  const scope = `${dateStamp}/${opts.region}/s3/aws4_request`;
  const stringToSign =
    `AWS4-HMAC-SHA256\n` +
    `${amzDate}\n` +
    `${scope}\n` +
    `${sha256Hex(canonicalRequest)}`;

  const signingKey = deriveSigningKey(opts.credentials.secretAccessKey, dateStamp, opts.region);
  const expectedSig = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  const expectedBuf = Buffer.from(expectedSig, "utf8");
  const actualBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.byteLength !== actualBuf.byteLength || !timingSafeEqual(expectedBuf, actualBuf)) {
    return "SignatureDoesNotMatch";
  }
  return undefined;
}

/**
 * Verifies an incoming header-signed AWS SigV4 S3 request (`Authorization` header).
 * Returns `undefined` if valid, or an S3 error code string if invalid.
 */
export function verifyHeaderSigV4Request(opts: {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly payloadHash: string;
  readonly region: string;
  readonly credentials: AwsCredentials;
}): string | undefined {
  const auth = opts.headers["authorization"];
  if (!auth || !auth.startsWith("AWS4-HMAC-SHA256 ")) {
    return "AccessDenied";
  }
  const fields: Record<string, string> = {};
  for (const part of auth.slice("AWS4-HMAC-SHA256 ".length).split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    fields[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  const credential = fields["Credential"];
  const signedHeadersStr = fields["SignedHeaders"];
  const signature = fields["Signature"];
  const amzDate = opts.headers["x-amz-date"];
  if (!credential || !signedHeadersStr || !signature || !amzDate) {
    return "AuthorizationHeaderMalformed";
  }
  const credParts = credential.split("/");
  if (credParts.length !== 5 || credParts[0] !== opts.credentials.accessKeyId) {
    return "InvalidAccessKeyId";
  }
  const dateStamp = credParts[1]!;
  if (credParts[2] !== opts.region || credParts[3] !== "s3" || credParts[4] !== "aws4_request") {
    return "SignatureDoesNotMatch";
  }
  const headersMap: Record<string, string> = {};
  for (const name of signedHeadersStr.split(";")) {
    const lower = name.toLowerCase();
    if (lower === "host") {
      headersMap["host"] = opts.headers["host"] ?? opts.url.host;
    } else {
      const val = opts.headers[lower];
      if (val === undefined) return "SignatureDoesNotMatch";
      headersMap[lower] = val;
    }
  }
  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headersMap);
  const queryPairs: Array<readonly [string, string]> = [...opts.url.searchParams.entries()];
  const canonicalUri = encodeS3Path(decodeURIComponent(opts.url.pathname));
  const canonicalQuery = canonicalizeQuery(queryPairs);

  const canonicalRequest =
    `${opts.method.toUpperCase()}\n` +
    `${canonicalUri}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeaders}\n` +
    `${opts.payloadHash}`;

  const scope = `${dateStamp}/${opts.region}/s3/aws4_request`;
  const stringToSign =
    `AWS4-HMAC-SHA256\n` +
    `${amzDate}\n` +
    `${scope}\n` +
    `${sha256Hex(canonicalRequest)}`;

  const signingKey = deriveSigningKey(opts.credentials.secretAccessKey, dateStamp, opts.region);
  const expectedSig = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  const expectedBuf = Buffer.from(expectedSig, "utf8");
  const actualBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.byteLength !== actualBuf.byteLength || !timingSafeEqual(expectedBuf, actualBuf)) {
    return "SignatureDoesNotMatch";
  }
  return undefined;
}
