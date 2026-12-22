import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import {
  ClientId,
  PrincipalId,
  err,
  ok,
  systemClock,
  type Clock,
  type Permission,
  type Principal,
  type PrincipalKind,
  type Result,
} from "@seroni/core";
import type { ServiceClient } from "@seroni/httpclient";
import { decodeBase64UrlCanonical } from "./base64url.ts";
import type { AuthPrincipal } from "./session-manager.ts";

export type JwtAlgorithm = "RS256" | "ES256" | "EdDSA" | "ML-DSA-65";

export type TokenInvalidReason =
  | "malformed"
  | "alg"
  | "kid"
  | "signature"
  | "expired"
  | "not_yet_valid"
  | "issuer"
  | "audience"
  | "token_use"
  | "claims";

export interface TokenError {
  readonly reason: TokenInvalidReason;
  readonly message: string;
}

export interface Jwk {
  readonly kty: string;
  readonly kid?: string;
  readonly use?: string;
  readonly alg?: string;
  readonly [key: string]: unknown;
}

export interface ParsedJwk {
  readonly kid: string;
  readonly kty: string;
  readonly alg?: string;
  readonly keyObject: KeyObject;
}

const ML_DSA_65_SIG_BYTES = 3309;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function parseJwkToKey(jwk: Jwk): ParsedJwk | null {
  if (!jwk || typeof jwk !== "object") return null;
  if (typeof jwk.kid !== "string" || jwk.kid.length === 0) return null;
  if (jwk.use !== undefined && jwk.use !== "sig") return null;

  try {
    if (jwk.kty === "RSA" || jwk.kty === "EC" || jwk.kty === "OKP") {
      const keyObject = createPublicKey({ key: jwk as unknown as Record<string, unknown>, format: "jwk" });
      return {
        kid: jwk.kid,
        kty: jwk.kty,
        ...(typeof jwk.alg === "string" ? { alg: jwk.alg } : {}),
        keyObject,
      };
    }
    if (
      jwk.kty === "AKP" &&
      jwk.alg === "ML-DSA-65" &&
      typeof jwk["pub"] === "string" &&
      !("priv" in jwk)
    ) {
      // Node 26 & Bun 1.4 both accept AKP ML-DSA-65 JWK natively via node:crypto!
      const keyObject = createPublicKey({ key: jwk as unknown as Record<string, unknown>, format: "jwk" });
      return {
        kid: jwk.kid,
        kty: "AKP",
        alg: "ML-DSA-65",
        keyObject,
      };
    }
  } catch {
    return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// JWKS Cache (static or fetched via @seroni/httpclient ServiceClient)
// ---------------------------------------------------------------------------

export interface JwksCacheOptions {
  readonly client: ServiceClient;
  readonly jwksPath: string;
  readonly clock?: Clock;
  /** Minimum interval between refreshes triggered by an unknown kid (default 30s). */
  readonly minRefreshIntervalMs?: number;
  /** Normal cache TTL before background/next-lookup refresh (default 15m). */
  readonly ttlMs?: number;
}

export class JwksCache {
  readonly #client: ServiceClient | undefined;
  readonly #jwksPath: string;
  readonly #clock: Clock;
  readonly #minRefreshIntervalMs: number;
  readonly #ttlMs: number;

  #keys = new Map<string, ParsedJwk>();
  #lastFetchMs = -Infinity;
  #lastFailureMs = -Infinity;
  #hasLoaded = false;
  #inFlight: Promise<boolean> | undefined;

  constructor(opts: JwksCacheOptions) {
    this.#client = opts.client;
    this.#jwksPath = opts.jwksPath;
    this.#clock = opts.clock ?? systemClock();
    this.#minRefreshIntervalMs = opts.minRefreshIntervalMs ?? 30_000;
    this.#ttlMs = opts.ttlMs ?? 15 * 60_000;
  }

  static fromStatic(jwks: readonly Jwk[]): JwksCache {
    const cache = new JwksCache({
      client: undefined as unknown as ServiceClient,
      jwksPath: "",
    });
    cache.#loadKeys(jwks);
    cache.#hasLoaded = true;
    cache.#lastFetchMs = Number.POSITIVE_INFINITY;
    return cache;
  }

  #loadKeys(jwks: readonly Jwk[]): void {
    const next = new Map<string, ParsedJwk>();
    for (const raw of jwks) {
      const parsed = parseJwkToKey(raw);
      if (parsed) {
        next.set(parsed.kid, parsed);
      }
    }
    this.#keys = next;
  }

  async #refresh(): Promise<boolean> {
    if (!this.#client) return this.#hasLoaded;
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = (async () => {
      try {
        const res = await this.#client!.get(this.#jwksPath);
        const now = this.#clock.monotonicMs();
        if (!res.ok || res.value.status < 200 || res.value.status >= 300) {
          this.#lastFailureMs = now;
          if (this.#hasLoaded) {
            this.#lastFetchMs = now;
          }
          return false;
        }
        const parsed = res.value.json<{ keys?: Jwk[] }>();
        if (parsed.ok && Array.isArray(parsed.value.keys)) {
          this.#loadKeys(parsed.value.keys);
          this.#hasLoaded = true;
          this.#lastFetchMs = now;
          return true;
        }
        this.#lastFailureMs = now;
        if (this.#hasLoaded) {
          this.#lastFetchMs = now;
        }
        return false;
      } finally {
        this.#inFlight = undefined;
      }
    })();
    return this.#inFlight;
  }

  /**
   * Looks up a signing key by `kid`, distinguishing an unreadable JWKS endpoint
   * (`err(...)`, answered HTTP 503) from an unknown `kid` (`ok(undefined)`).
   */
  async getKeyChecked(kid: string): Promise<Result<ParsedJwk | undefined, string>> {
    const now = this.#clock.monotonicMs();

    if (this.#client) {
      if (!this.#hasLoaded) {
        // Initial fetch failure backs off for 5 seconds per contract section 5.2
        if (this.#lastFailureMs === -Infinity || now - this.#lastFailureMs >= 5_000) {
          await this.#refresh();
        }
        if (!this.#hasLoaded) {
          return err("the platform's keys cannot be read");
        }
      } else if (now - this.#lastFetchMs >= this.#ttlMs) {
        await this.#refresh();
      }
    }

    const found = this.#keys.get(kid);
    if (found) return ok(found);

    // Unknown kid: refresh only if minRefreshIntervalMs has elapsed since last fetch
    if (this.#client && now - this.#lastFetchMs >= this.#minRefreshIntervalMs) {
      await this.#refresh();
      return ok(this.#keys.get(kid));
    }

    return ok(undefined);
  }

  async getKey(kid: string): Promise<ParsedJwk | undefined> {
    const res = await this.getKeyChecked(kid);
    return res.ok ? res.value : undefined;
  }
}

// ---------------------------------------------------------------------------
// ClaimsMapper (FlowCatalyst/Logres default + standard OIDC mapper)
// ---------------------------------------------------------------------------

export interface MappedPrincipal {
  /** The core principal; its `permissions` are the token's own (the `scope` of an access token). */
  readonly principal: Principal;
  readonly clients: readonly string[];
  readonly applications: readonly string[];
  readonly tier?: string;
  readonly name?: string;
  readonly email?: string;
  /** The `client_id` claim: the platform id of the principal's own client. */
  readonly homeClient?: string;
  /** Role names (`{application}:{role}`), kept apart from permissions. */
  readonly roles?: readonly string[];
  /** The permissions a bearer access token carries; empty for an id_token. Default: `principal.permissions`. */
  readonly scopes?: readonly string[];
}

/** The principal as sessions and permission mappings see it (Go: `auth.Principal`). */
export function toAuthPrincipal(m: MappedPrincipal): AuthPrincipal {
  const str = (v: string | undefined): string | undefined => (v !== undefined && v !== "" ? v : undefined);
  const name = str(m.name);
  const email = str(m.email);
  const tier = str(m.tier);
  const homeClient = str(m.homeClient);
  return {
    id: m.principal.id,
    kind: m.principal.kind === "service" ? "SERVICE" : "USER",
    ...(name !== undefined ? { name } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(homeClient !== undefined ? { homeClient } : {}),
    clients: [...m.clients],
    applications: [...m.applications],
    roles: [...(m.roles ?? [])],
    scopes: [...(m.scopes ?? m.principal.permissions)],
  };
}

export type ClaimsMapper = (
  claims: Readonly<Record<string, unknown>>,
  withScopes: boolean,
) => MappedPrincipal | null;

function readStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === "string" && item.length > 0) {
      out.push(item);
    }
  }
  return out;
}

function parsePrincipalId(raw: unknown): PrincipalId | null {
  const res = PrincipalId.parse(raw);
  return res.ok ? res.value : null;
}

export const defaultLogresClaimsMapper: ClaimsMapper = (claims, withScopes) => {
  const sub = parsePrincipalId(claims["sub"]);
  if (!sub) return null;

  const rawType = claims["type"];
  let kind: PrincipalKind = "user";
  if (rawType === "SERVICE") kind = "service";

  const perms = new Set<string>();
  if (withScopes && typeof claims["scope"] === "string") {
    for (const s of claims["scope"].split(/\s+/)) {
      if (s) perms.add(s);
    }
  }

  const clients: string[] = [];
  if (Array.isArray(claims["clients"])) {
    for (const c of claims["clients"]) {
      if (typeof c === "string" && c.length > 0) clients.push(c);
    }
  }

  const applications = readStringArray(claims["applications"]);
  const tier = typeof claims["tier"] === "string" ? claims["tier"] : undefined;
  const text = (k: string): string | undefined => (typeof claims[k] === "string" && claims[k] !== "" ? (claims[k] as string) : undefined);
  const name = text("name");
  const email = text("email");
  const homeClient = text("client_id");

  return {
    principal: Object.freeze({
      id: sub,
      kind,
      permissions: Object.freeze([...perms] as Permission[]),
    }),
    clients,
    applications,
    roles: readStringArray(claims["roles"]),
    ...(tier !== undefined ? { tier } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(homeClient !== undefined ? { homeClient } : {}),
  };
};

export interface OidcClaimsMapperOptions {
  readonly subjectClaim?: string;
  readonly clientClaim?: string;
  readonly defaultClient?: string;
  readonly permissionsClaim?: string;
  readonly rolesClaim?: string;
  readonly scopeAsPermissions?: boolean;
  readonly defaultKind?: PrincipalKind;
}

/**
 * Configurable ClaimsMapper for standard OIDC providers
 * (Auth0, Keycloak, Microsoft Entra ID, AWS Cognito, Okta).
 */
export function oidcClaimsMapper(opts: OidcClaimsMapperOptions = {}): ClaimsMapper {
  const subjectClaim = opts.subjectClaim ?? "sub";
  const clientClaim = opts.clientClaim ?? "client_id";
  const permissionsClaim = opts.permissionsClaim ?? "permissions";
  const rolesClaim = opts.rolesClaim ?? "roles";
  const scopeAsPermissions = opts.scopeAsPermissions ?? false;
  const defaultKind = opts.defaultKind ?? "user";

  return (claims, withScopes) => {
    const sub = parsePrincipalId(claims[subjectClaim]);
    if (!sub) return null;

    const perms = new Set<string>();
    for (const p of readStringArray(claims[permissionsClaim])) perms.add(p);
    for (const r of readStringArray(claims[rolesClaim])) perms.add(r);
    // Keycloak realm_access.roles convenience
    const realmAccess = claims["realm_access"];
    if (realmAccess && typeof realmAccess === "object") {
      for (const r of readStringArray((realmAccess as Record<string, unknown>)["roles"])) {
        perms.add(r);
      }
    }
    if (scopeAsPermissions && withScopes && typeof claims["scope"] === "string") {
      for (const s of claims["scope"].split(/\s+/)) {
        if (s && s !== "openid" && s !== "profile" && s !== "email" && s !== "offline_access") {
          perms.add(s);
        }
      }
    }

    const clients: string[] = [];
    const rawClient = claims[clientClaim];
    if (typeof rawClient === "string" && rawClient.length > 0) {
      clients.push(rawClient);
    } else if (Array.isArray(rawClient)) {
      for (const c of rawClient) {
        if (typeof c === "string" && c.length > 0) clients.push(c);
      }
    } else if (opts.defaultClient) {
      clients.push(opts.defaultClient);
    }

    return {
      principal: Object.freeze({
        id: sub,
        kind: defaultKind,
        permissions: Object.freeze([...perms] as Permission[]),
      }),
      clients,
      roles: readStringArray(claims[rolesClaim]),
      scopes: [...perms],
      applications: readStringArray(claims["applications"]),
    };
  };
}

// ---------------------------------------------------------------------------
// JwtVerifier
// ---------------------------------------------------------------------------

export interface VerifiedJwt {
  readonly header: Readonly<Record<string, unknown>>;
  readonly claims: Readonly<Record<string, unknown>>;
  readonly mapped: MappedPrincipal;
}

export interface JwtVerifierOptions {
  readonly issuer: string;
  readonly audience?: string;
  readonly jwks: JwksCache;
  readonly clock?: Clock;
  /** Pinned allowed algorithms (default: ["RS256", "ML-DSA-65"] matching platform defaults). */
  readonly allowedAlgs?: readonly JwtAlgorithm[] | undefined;
  /** Clock skew tolerance in seconds (default: 60). */
  readonly clockSkewSec?: number;
  /** Expected `token_use` claim for access tokens (default: "api"; pass "" to disable). */
  readonly requireTokenUse?: string;
  readonly claimsMapper?: ClaimsMapper | undefined;
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const text = UTF8_DECODER.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function keyMatchesAlg(key: ParsedJwk, alg: JwtAlgorithm): boolean {
  if (key.alg !== undefined && key.alg !== alg) {
    return false;
  }
  switch (alg) {
    case "RS256":
      return key.kty === "RSA" && key.keyObject.asymmetricKeyType === "rsa";
    case "ES256":
      return key.kty === "EC" && key.keyObject.asymmetricKeyType === "ec";
    case "EdDSA":
      return key.kty === "OKP" && key.keyObject.asymmetricKeyType === "ed25519";
    case "ML-DSA-65":
      return key.kty === "AKP" && key.keyObject.asymmetricKeyType === "ml-dsa-65";
  }
}

function verifySignature(
  alg: JwtAlgorithm,
  signingInput: Uint8Array,
  sigBytes: Uint8Array,
  key: ParsedJwk,
): boolean {
  if (!keyMatchesAlg(key, alg)) return false;
  try {
    switch (alg) {
      case "RS256":
        return cryptoVerify("sha256", signingInput, key.keyObject, sigBytes);
      case "ES256":
        if (sigBytes.byteLength !== 64) return false;
        return cryptoVerify(
          "sha256",
          signingInput,
          { key: key.keyObject, dsaEncoding: "ieee-p1363" },
          sigBytes,
        );
      case "EdDSA":
        if (sigBytes.byteLength !== 64) return false;
        return cryptoVerify(null, signingInput, key.keyObject, sigBytes);
      case "ML-DSA-65":
        if (sigBytes.byteLength !== ML_DSA_65_SIG_BYTES) return false;
        return cryptoVerify(null, signingInput, key.keyObject, sigBytes);
    }
  } catch {
    return false;
  }
}

export class JwtVerifier {
  readonly #issuer: string;
  readonly #audience: string;
  readonly #jwks: JwksCache;
  readonly #clock: Clock;
  readonly #allowedAlgs: ReadonlySet<JwtAlgorithm>;
  readonly #clockSkewSec: number;
  readonly #requireTokenUse: string;
  readonly #claimsMapper: ClaimsMapper;

  constructor(opts: JwtVerifierOptions) {
    this.#issuer = opts.issuer;
    this.#audience = opts.audience ?? opts.issuer;
    this.#jwks = opts.jwks;
    this.#clock = opts.clock ?? systemClock();
    this.#allowedAlgs = new Set(opts.allowedAlgs ?? ["RS256", "ML-DSA-65"]);
    this.#clockSkewSec = opts.clockSkewSec ?? 60;
    this.#requireTokenUse = opts.requireTokenUse ?? "api";
    this.#claimsMapper = opts.claimsMapper ?? defaultLogresClaimsMapper;
  }

  /** The same verifier for tokens addressed to another audience (a protected resource). */
  forAudience(audience: string): JwtVerifier {
    return new JwtVerifier({
      issuer: this.#issuer,
      audience,
      jwks: this.#jwks,
      clock: this.#clock,
      allowedAlgs: [...this.#allowedAlgs],
      clockSkewSec: this.#clockSkewSec,
      requireTokenUse: this.#requireTokenUse,
      claimsMapper: this.#claimsMapper,
    });
  }

  /** The audience access tokens must name. */
  get audience(): string {
    return this.#audience;
  }

  async verifyAccessToken(token: string): Promise<Result<VerifiedJwt, TokenError>> {
    return this.#verify(token, {
      expectedAudience: this.#audience,
      expectedTokenUse: this.#requireTokenUse,
      withScopes: true,
    });
  }

  async verifyIdToken(
    token: string,
    opts: { readonly clientId: string; readonly expectedNonce?: string },
  ): Promise<Result<VerifiedJwt, TokenError>> {
    const res = await this.#verify(token, {
      expectedAudience: opts.clientId,
      expectedTokenUse: "",
      withScopes: false,
    });
    if (!res.ok) return res;
    if (opts.expectedNonce !== undefined && res.value.claims["nonce"] !== opts.expectedNonce) {
      return err({ reason: "claims", message: "ID token nonce mismatch" });
    }
    return res;
  }

  async #verify(
    token: string,
    opts: { readonly expectedAudience: string; readonly expectedTokenUse: string; readonly withScopes: boolean },
  ): Promise<Result<VerifiedJwt, TokenError>> {
    if (typeof token !== "string" || token.length === 0) {
      return err({ reason: "malformed", message: "empty token" });
    }

    // 1. Compact JWS must have exactly 3 dot-separated parts
    const d1 = token.indexOf(".");
    if (d1 < 0) return err({ reason: "malformed", message: "missing JWS separator" });
    const d2 = token.indexOf(".", d1 + 1);
    if (d2 < 0 || token.indexOf(".", d2 + 1) >= 0) {
      return err({ reason: "malformed", message: "JWS must have exactly 3 segments" });
    }

    const part0 = token.slice(0, d1);
    const part1 = token.slice(d1 + 1, d2);
    const part2 = token.slice(d2 + 1);

    // 2. Strictly decode header (canonical base64url + JSON object)
    const headerBytes = decodeBase64UrlCanonical(part0);
    if (!headerBytes.ok) {
      return err({ reason: "malformed", message: "non-canonical header encoding" });
    }
    const header = parseJsonObject(headerBytes.value);
    if (!header) {
      return err({ reason: "malformed", message: "invalid JWS header JSON" });
    }

    // 3. Pin alg strictly to configured asymmetric algorithms (never "none", never HS*)
    const alg = header["alg"];
    if (typeof alg !== "string" || !this.#allowedAlgs.has(alg as JwtAlgorithm)) {
      return err({ reason: "alg", message: "disallowed or missing JWT algorithm" });
    }

    // 4. Key lookup by kid
    const kid = header["kid"];
    if (typeof kid !== "string" || kid.length === 0) {
      return err({ reason: "kid", message: "missing JWT kid" });
    }
    const key = await this.#jwks.getKey(kid);
    if (!key) {
      return err({ reason: "kid", message: "unknown JWT kid" });
    }

    // 5. Decode signature strictly as canonical base64url
    if (part2.length === 0) {
      return err({ reason: "signature", message: "empty signature" });
    }
    const sigBytes = decodeBase64UrlCanonical(part2);
    if (!sigBytes.ok) {
      return err({ reason: "signature", message: "non-canonical signature encoding" });
    }

    // 6. Verify cryptographic signature over exact ASCII "<part0>.<part1>"
    const signingInput = Buffer.from(`${part0}.${part1}`, "ascii");
    if (!verifySignature(alg as JwtAlgorithm, signingInput, sigBytes.value, key)) {
      return err({ reason: "signature", message: "JWT signature verification failed" });
    }

    // 7. Decode payload strictly as canonical base64url + JSON object
    const payloadBytes = decodeBase64UrlCanonical(part1);
    if (!payloadBytes.ok) {
      return err({ reason: "malformed", message: "non-canonical payload encoding" });
    }
    const claims = parseJsonObject(payloadBytes.value);
    if (!claims) {
      return err({ reason: "malformed", message: "invalid JWT payload JSON" });
    }

    // 8. Validate registered & platform claims
    if (claims["iss"] !== this.#issuer) {
      return err({ reason: "issuer", message: "JWT issuer mismatch" });
    }

    const aud = claims["aud"];
    const audOk =
      typeof aud === "string"
        ? aud === opts.expectedAudience
        : Array.isArray(aud) && aud.includes(opts.expectedAudience);
    if (!audOk) {
      return err({ reason: "audience", message: "JWT audience mismatch" });
    }

    const nowSec = Math.floor(Number(this.#clock.now()) / 1000);
    const exp = claims["exp"];
    if (typeof exp !== "number" || !Number.isFinite(exp)) {
      return err({ reason: "expired", message: "JWT missing exp" });
    }
    if (nowSec >= exp + this.#clockSkewSec) {
      return err({ reason: "expired", message: "JWT has expired" });
    }

    const nbf = claims["nbf"];
    if (nbf !== undefined) {
      if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
        return err({ reason: "not_yet_valid", message: "JWT invalid nbf" });
      }
      if (nowSec + this.#clockSkewSec < nbf) {
        return err({ reason: "not_yet_valid", message: "JWT not yet valid" });
      }
    }

    if (opts.expectedTokenUse.length > 0) {
      if (claims["token_use"] !== opts.expectedTokenUse) {
        return err({ reason: "token_use", message: "JWT token_use mismatch" });
      }
    }

    const mapped = this.#claimsMapper(claims, opts.withScopes);
    if (!mapped) {
      return err({ reason: "claims", message: "JWT claims could not be mapped to a principal" });
    }

    return ok({ header, claims, mapped });
  }
}

/**
 * Whether `clients` lets a principal act for `client` (contract 7.3): an entry that is `*`, equals
 * the value, starts with `{value}:` (the value is an id) or ends with `:{value}` (an identifier).
 */
export function mayActForClient(clients: readonly string[], client: string): boolean {
  if (client === "") return false;
  for (const entry of clients) {
    if (entry === "*" || entry === client || entry.startsWith(`${client}:`)) return true;
    const colon = entry.indexOf(":");
    if (colon >= 0 && entry.slice(colon + 1) === client) return true;
  }
  return false;
}

const CLIENT_IDENTIFIER_RE = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The default client selection (contract 7.3): the home client's identifier from the `clients`
 * entry `{homeClient}:{identifier}`; else the identifier of a sole `{id}:{identifier}` entry (a
 * CLIENT-tier service token); else `_platform`. A header, when given, names the client instead,
 * and the principal must be allowed to act for it (`CLIENT_NOT_PERMITTED` otherwise).
 */
export function resolveClientForPrincipal(
  mapped: MappedPrincipal,
  requestedClientHeader?: string | null,
): Result<ClientId, string> {
  const allowed = mapped.clients;

  if (requestedClientHeader && requestedClientHeader.trim().length > 0) {
    const parsed = ClientId.parse(requestedClientHeader.trim());
    if (!parsed.ok) return err("the principal may not act for this client");
    if (parsed.value !== ClientId.PLATFORM && !mayActForClient(allowed, parsed.value)) {
      return err("the principal may not act for this client");
    }
    return ok(parsed.value);
  }

  let identifier: string | undefined;
  const home = mapped.homeClient;
  if (home !== undefined && home !== "") {
    for (const entry of allowed) {
      if (entry.startsWith(`${home}:`) && entry.length > home.length + 1) {
        identifier = entry.slice(home.length + 1);
        break;
      }
    }
  }
  if (identifier === undefined && allowed.length === 1) {
    const colon = allowed[0]!.indexOf(":", 1);
    if (colon > 0 && colon < allowed[0]!.length - 1) identifier = allowed[0]!.slice(colon + 1);
  }
  if (identifier !== undefined && CLIENT_IDENTIFIER_RE.test(identifier)) {
    const parsed = ClientId.parse(identifier);
    if (parsed.ok) return ok(parsed.value);
  }
  return ok(ClientId.PLATFORM);
}
