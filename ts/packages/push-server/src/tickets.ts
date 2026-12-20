import { createPrivateKey, createPublicKey, sign as edSign, type KeyObject } from "node:crypto";
import { Buffer } from "node:buffer";
import { b64urlDecode, b64urlEncode } from "./b64url.ts";

/** Ticket facts of push contract section 6.4: the audience every ticket names. */
export const TICKET_AUDIENCE = "fw-push";
/** How long a minted ticket may be used to subscribe (`exp - iat`). */
export const TICKET_TTL_MS = 2 * 60_000;
/** The most topic patterns one ticket grants. */
export const MAX_TICKET_TOPICS = 100;

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const KID_RE = /^[A-Za-z0-9._-]{1,64}$/;
interface TicketKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly publicRaw: Uint8Array;
}

/**
 * `push.ticket.key`: the signing key first, then the previous one. The previous key only appears in
 * the JWKS, so the gateway still verifies the tickets it signed until they expire.
 */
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
      keys.push({ kid, privateKey, publicRaw });
    }
    if (keys.length > 2) return "at most two keys: the current one and the previous one";
    return new TicketKeys(keys);
  }

  /** The JWKS of the public keys, current first: what `Pushes.gatewaySync` sends the gateway. */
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

  /** The kid of the key that signs. */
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
