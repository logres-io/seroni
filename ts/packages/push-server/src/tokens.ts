import { createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { b64urlDecode, b64urlEncode } from "./b64url.ts";

/** The 401 codes of `GET {base}/push/stream` (push contract 6.2). */
export const TOKEN_INVALID = "STREAM_TOKEN_INVALID";
export const TOKEN_EXPIRED = "STREAM_TOKEN_EXPIRED";

const MAC_CONTEXT = "fw-push-stream:";

/** What a stream token carries: the granted topics, the stream's client, who holds it, the expiry. */
export interface StreamClaims {
  readonly client: string;
  readonly principal: string;
  readonly device: string;
  readonly session: string;
  readonly topics: readonly string[];
  /** Epoch seconds. */
  readonly exp: number;
}

function mac(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(MAC_CONTEXT + payload, "utf8").digest();
}

/** `base64url(claims JSON) "." base64url(HMAC-SHA256)`, with the claims in the order of the other hosts. */
export function signStreamToken(secret: string, c: StreamClaims): string {
  const claims: Record<string, unknown> = { v: 1, c: c.client };
  if (c.principal !== "") claims["p"] = c.principal;
  if (c.device !== "") claims["d"] = c.device;
  if (c.session !== "") claims["s"] = c.session;
  claims["t"] = c.topics;
  claims["exp"] = c.exp;
  const payload = b64urlEncode(JSON.stringify(claims));
  return `${payload}.${b64urlEncode(mac(secret, payload))}`;
}

/** The claims, or the 401 code. */
export function verifyStreamToken(
  secret: string,
  token: string,
  nowMs: number,
): { readonly claims: StreamClaims } | { readonly code: typeof TOKEN_INVALID | typeof TOKEN_EXPIRED } {
  const invalid = { code: TOKEN_INVALID } as const;
  const dot = token.indexOf(".");
  if (dot < 0 || token.length > 64 * 1024) return invalid;
  const payload = token.slice(0, dot);
  const got = b64urlDecode(token.slice(dot + 1));
  const want = mac(secret, payload);
  if (got === undefined || got.length !== want.length || !timingSafeEqual(got, want)) return invalid;
  const raw = b64urlDecode(payload);
  if (raw === undefined) return invalid;
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
  } catch {
    return invalid;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return invalid;
  const o = v as Record<string, unknown>;
  const str = (k: string): string => (typeof o[k] === "string" ? (o[k] as string) : "");
  const topics = o["t"];
  const exp = o["exp"];
  if (
    o["v"] !== 1 ||
    !Array.isArray(topics) ||
    topics.length === 0 ||
    !topics.every((t) => typeof t === "string") ||
    str("c") === "" ||
    typeof exp !== "number" ||
    !Number.isFinite(exp)
  ) {
    return invalid;
  }
  if (nowMs >= exp * 1000) return { code: TOKEN_EXPIRED };
  return {
    claims: {
      client: str("c"),
      principal: str("p"),
      device: str("d"),
      session: str("s"),
      topics: topics as string[],
      exp,
    },
  };
}
