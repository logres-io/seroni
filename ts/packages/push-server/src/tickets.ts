import {
  createPrivateKey,
  createPublicKey,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from "node:crypto";
import { Buffer } from "node:buffer";
import { b64urlDecode, b64urlEncode } from "./b64url.ts";
import { matchAny, parsePattern, patternApplication, type Pattern } from "./rules.ts";
import { isApplication } from "./topics.ts";

/** Ticket facts of push contract section 6.4. */
export const TICKET_AUDIENCE = "fw-push";
/** How long a minted ticket may be used to subscribe (`exp - iat`). */
export const TICKET_TTL_MS = 2 * 60_000;
/** The longest `exp - iat` a ticket may have. */
export const MAX_TICKET_TTL_MS = 5 * 60_000;
export const MAX_TICKET_TOPICS = 100;

/** The reasons a ticket grants nothing (`conformance/push/tickets.json`); its topics are `TICKET_INVALID`. */
export const TicketReason = {
  ALG: "alg",
  KID: "kid",
  SIGNATURE: "signature",
  ISS: "iss",
  AUD: "aud",
  TIMES: "times",
  EXPIRED: "expired",
  CLIENT: "client",
  TOPICS: "topics",
  OUTSIDE_ISS: "topic-outside-iss",
  CNF: "cnf",
  STREAM_EXP: "stream-exp",
  CLIENT_MISMATCH: "client-mismatch",
} as const;
export type TicketReason = (typeof TicketReason)[keyof typeof TicketReason];

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const KID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CLIENT_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function isValidClient(s: string): boolean {
  return CLIENT_RE.test(s);
}

export function publicKeyObject(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
}

interface TicketKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly publicRaw: Uint8Array;
  readonly publicKey: KeyObject;
}

/** `push.ticket.key`: the signing key first, then the previous one (verification only). */
export class TicketKeys {
  readonly #keys: readonly TicketKey[];

  private constructor(keys: readonly TicketKey[]) {
    this.#keys = keys;
  }

  /**
   * Reads `<kid>:<base64url of a 32-byte Ed25519 seed>`, comma-separated, signing key first, at most
   * two, kids `[A-Za-z0-9._-]{1,64}` and distinct. A string is the reason it was refused.
   */
  static parse(text: string): TicketKeys | string {
    const keys: TicketKey[] = [];
    for (const raw of text.split(",")) {
      const entry = raw.trim();
      const colon = entry.indexOf(":");
      const kid = colon < 0 ? "" : entry.slice(0, colon);
      if (colon < 0 || !KID_RE.test(kid)) {
        return "each key is <kid>:<base64url of a 32-byte Ed25519 seed>, the kid [A-Za-z0-9._-]{1,64}";
      }
      const seed = b64urlDecode(entry.slice(colon + 1));
      if (seed === undefined || seed.length !== 32) {
        return `key '${kid}' is not the base64url of a 32-byte Ed25519 seed`;
      }
      if (keys.some((k) => k.kid === kid)) return `the kid '${kid}' is given twice`;
      const privateKey = createPrivateKey({
        key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
        format: "der",
        type: "pkcs8",
      });
      const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
      const publicRaw = new Uint8Array(spki.subarray(spki.length - 32));
      keys.push({ kid, privateKey, publicRaw, publicKey: publicKeyObject(publicRaw) });
    }
    if (keys.length > 2) return "at most two keys: the current one and the previous one";
    return new TicketKeys(keys);
  }

  /** The public key of `kid`, raw. */
  publicKeyOf(kid: string): Uint8Array | undefined {
    return this.#keys.find((k) => k.kid === kid)?.publicRaw;
  }

  /** `GET {base}/push/keys`: the public keys, current first. */
  jwks(): string {
    return JSON.stringify({
      keys: this.#keys.map((k) => ({
        kty: "OKP",
        crv: "Ed25519",
        kid: k.kid,
        x: b64urlEncode(k.publicRaw),
        alg: "EdDSA",
        use: "sig",
      })),
    });
  }

  /** The claims as a JWS compact, EdDSA, with the signing key's kid. */
  sign(c: TicketClaims): string {
    const key = this.#keys[0];
    if (key === undefined) throw new Error("no ticket key");
    const claims: Record<string, unknown> = {
      iss: c.iss,
      aud: c.aud,
      client: c.client,
      topics: c.topics,
    };
    if (c.sub !== undefined && c.sub !== "") claims["sub"] = c.sub;
    if (c.cnf !== undefined) claims["cnf"] = c.cnf;
    claims["iat"] = c.iat;
    claims["exp"] = c.exp;
    if (c.streamExp !== undefined && c.streamExp !== 0) claims["stream-exp"] = c.streamExp;
    const header = b64urlEncode(JSON.stringify({ alg: "EdDSA", kid: key.kid }));
    const body = b64urlEncode(JSON.stringify(claims));
    const signed = `${header}.${body}`;
    return `${signed}.${b64urlEncode(edSign(null, Buffer.from(signed, "utf8"), key.privateKey))}`;
  }

  get signingKid(): string | undefined {
    return this.#keys[0]?.kid;
  }
}

/** A ticket's claims, in the order they are written. Times are epoch seconds. */
export interface TicketClaims {
  readonly iss: string;
  readonly aud: string;
  readonly client: string;
  readonly topics: readonly string[];
  readonly sub?: string;
  readonly cnf?: { readonly jkt: string };
  readonly iat: number;
  readonly exp: number;
  readonly streamExp?: number;
}

/**
 * A checked ticket. An invalid one grants nothing; `pats` then holds the patterns it names
 * (unverified), so its topics are denied `TICKET_INVALID` rather than `TOPIC_FORBIDDEN`.
 */
export interface Ticket {
  valid: boolean;
  reason: TicketReason | undefined;
  client: string;
  sub: string;
  readonly pats: readonly Pattern[];
  /** Epoch milliseconds. */
  streamExpMs: number;
}

export interface TicketCheck {
  /** The host's application code: the only issuer it knows (single-application hosts). */
  readonly application: string;
  readonly nowMs: number;
  /** The thumbprint of the request's verified DPoP key, "" for none. */
  readonly proofKey: string;
  /** `push.stream.max-lifetime` in ms: the default stream-exp is exp plus it. */
  readonly maxLifetimeMs: number;
  /** Makes the ticket's `iss` the application whose topics it may grant (push contract 17.16). */
  readonly multi: boolean;
  readonly publicKey: (iss: string, kid: string) => Uint8Array | undefined;
}

/** A ticket that is not a JWS compact with a JSON header and claims: 400. */
export const MALFORMED_TICKET = Symbol("malformed ticket");

function asObject(text: Uint8Array): Record<string, unknown> | undefined {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(text));
  } catch {
    return undefined;
  }
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** A NumericDate in seconds, as ms. */
function seconds(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1e11) return undefined;
  return Math.trunc(v) * 1000;
}

function namedPatterns(v: unknown): Pattern[] {
  if (!Array.isArray(v)) return [];
  const out: Pattern[] = [];
  for (const item of v) {
    if (typeof item !== "string") continue;
    const p = parsePattern(item);
    if (typeof p !== "string") out.push(p);
  }
  return out;
}

/** Verifies one ticket (push contract 6.4). */
export function checkTicket(raw: string, c: TicketCheck): Ticket | typeof MALFORMED_TICKET {
  const parts = raw.split(".");
  if (parts.length !== 3 || raw.length > 64 * 1024) return MALFORMED_TICKET;
  const [p0, p1, p2] = parts as [string, string, string];
  // every part in its canonical spelling only (token-spelling contract): else the ticket is malformed
  const headerBytes = b64urlDecode(p0);
  const claimsBytes = b64urlDecode(p1);
  const sig = b64urlDecode(p2);
  if (headerBytes === undefined || claimsBytes === undefined || sig === undefined) return MALFORMED_TICKET;
  const header = asObject(headerBytes);
  const claims = asObject(claimsBytes);
  if (header === undefined || claims === undefined) return MALFORMED_TICKET;

  const t: Ticket = {
    valid: false,
    reason: undefined,
    client: "",
    sub: "",
    pats: namedPatterns(claims["topics"]),
    streamExpMs: 0,
  };
  const bad = (reason: TicketReason): Ticket => {
    t.valid = false;
    t.reason = reason;
    return t;
  };

  if (header["alg"] !== "EdDSA") return bad("alg");
  if ("crit" in header) return bad("alg");
  const kid = typeof header["kid"] === "string" ? header["kid"] : "";
  const iss = typeof claims["iss"] === "string" ? claims["iss"] : "";
  let application = c.application;
  if (c.multi) {
    // the issuer names the application, and so the keys; one that is not an application code has none
    if (!isApplication(iss)) return bad("iss");
    application = iss;
  }
  const pub = c.publicKey(iss, kid);
  if (pub === undefined || pub.length !== 32) return bad("kid");
  let signatureOk = false;
  if (sig.length === 64) {
    try {
      signatureOk = edVerify(null, Buffer.from(`${p0}.${p1}`, "utf8"), publicKeyObject(pub), sig);
    } catch {
      signatureOk = false;
    }
  }
  if (!signatureOk) return bad("signature");
  if (iss !== application) return bad("iss");
  if (claims["aud"] !== TICKET_AUDIENCE) return bad("aud");
  const iat = seconds(claims["iat"]);
  const exp = seconds(claims["exp"]);
  if (iat === undefined || exp === undefined || exp <= iat || exp - iat > MAX_TICKET_TTL_MS || iat > c.nowMs + 60_000) {
    return bad("times");
  }
  if (c.nowMs >= exp) return bad("expired");
  const client = typeof claims["client"] === "string" ? claims["client"] : "";
  if (!isValidClient(client)) return bad("client");
  const topics = claims["topics"];
  if (!Array.isArray(topics) || topics.length === 0 || topics.length > MAX_TICKET_TOPICS || t.pats.length !== topics.length) {
    return bad("topics");
  }
  for (const p of t.pats) {
    if (patternApplication(p) !== application) return bad("topic-outside-iss");
  }
  if ("cnf" in claims) {
    const cnf = claims["cnf"];
    const jkt = cnf !== null && typeof cnf === "object" ? (cnf as Record<string, unknown>)["jkt"] : undefined;
    if (typeof jkt !== "string" || jkt === "" || c.proofKey === "" || jkt !== c.proofKey) return bad("cnf");
  }
  t.streamExpMs = exp + c.maxLifetimeMs;
  if ("stream-exp" in claims) {
    const se = seconds(claims["stream-exp"]);
    if (se === undefined || c.nowMs >= se) return bad("stream-exp");
    t.streamExpMs = se;
  }
  t.client = client;
  t.sub = typeof claims["sub"] === "string" ? claims["sub"] : "";
  t.valid = true;
  t.reason = undefined;
  return t;
}

export function ticketMatches(t: Ticket, topic: readonly string[]): boolean {
  return t.pats.some((p) => matchAny(p, topic));
}
