import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { systemClock, type Clock } from "@seroni/core";
import { encodeBase64Url } from "./base64url.ts";
import { computeDpopAccessTokenHash, FIELD_TOKEN_TYPE, type FieldTokens } from "./field.ts";
import type { Jwk } from "./jwt.ts";

// Test support for field-worker routes (contract 15.8): a token minter standing in for the
// platform, a device that signs DPoP proofs, and `fieldRequest`, which returns the two headers.

const b64 = (o: unknown): string => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));

/** Sets `changes` over `base`; a `null` value removes the claim (Go: nil). */
function apply(base: Record<string, unknown>, changes: Readonly<Record<string, unknown>>): void {
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) delete base[k];
    else base[k] = v;
  }
}

function randomText(bytes: number): string {
  return encodeBase64Url(new Uint8Array(randomBytes(bytes)));
}

export interface FieldTestProviderOptions {
  /** Default `https://platform.example.test`. */
  readonly issuer?: string;
  /** Default `fw-test-1`. */
  readonly kid?: string;
  readonly clock?: Clock;
  /** Default `test-app`; `fieldRequest` uses the verifier's own application. */
  readonly audience?: string;
}

/**
 * Stands in for the platform's field-token signer: RS256 with a key it publishes, JOSE `typ`
 * `fc-field+jwt`. Hand `jwks()` to `JwksCache.fromStatic` and `issuer` to the verifier.
 */
export class FieldTestProvider {
  readonly issuer: string;
  readonly kid: string;
  readonly clock: Clock;
  readonly #audience: string;
  readonly #privateKey: KeyObject;
  readonly #publicJwk: Jwk;

  constructor(opts: FieldTestProviderOptions = {}) {
    this.issuer = (opts.issuer ?? "https://platform.example.test").replace(/\/+$/, "");
    this.kid = opts.kid ?? "fw-test-1";
    this.clock = opts.clock ?? systemClock();
    this.#audience = opts.audience ?? "test-app";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.#privateKey = createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" }));
    this.#publicJwk = { ...(publicKey.export({ format: "jwk" }) as Jwk), kid: this.kid, alg: "RS256", use: "sig" };
  }

  /** The published key set. */
  jwks(): readonly Jwk[] {
    return [this.#publicJwk];
  }

  /**
   * A valid field access token for the test application, ten minutes long, bound to no device key
   * unless `changes` sets `cnf`. `changes` are set over the defaults; `null` removes a claim.
   */
  fieldToken(changes: Readonly<Record<string, unknown>> = {}): string {
    const nowSec = Math.floor(Number(this.clock.now()) / 1000);
    const claims: Record<string, unknown> = {
      iss: this.issuer,
      aud: this.#audience,
      sub: "fwu_TEST1",
      token_use: "field",
      client_id: "clt_TEST",
      client_identifier: "test-client",
      worker_code: "W001",
      name: "Test Worker",
      device_id: "fwd_TEST1",
      device_mode: "PERSONAL",
      sid: "fws_TEST1",
      amr: ["pin"],
      auth_time: nowSec,
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + 600,
      jti: randomText(12),
    };
    apply(claims, changes);
    const h = b64({ alg: "RS256", kid: this.kid, typ: FIELD_TOKEN_TYPE });
    const p = b64(claims);
    const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), this.#privateKey);
    return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
  }

  /** `fieldToken` bound to a device's key (`cnf.jkt`). */
  fieldTokenFor(device: FieldTestDevice, changes: Readonly<Record<string, unknown>> = {}): string {
    return this.fieldToken({ cnf: { jkt: device.jkt }, ...changes });
  }
}

export interface ProofOptions {
  /** `htm` claim (default the method). */
  readonly htm?: string;
  /** `htu` claim (default the URL). */
  readonly htu?: string;
  /** `ath` claim (default the hash of the token). */
  readonly ath?: string;
  /** `jti` claim (default random); reuse one to test a replay. */
  readonly jti?: string;
  /** `iat` in epoch seconds (default the device clock). */
  readonly iat?: number;
  readonly withoutNonce?: boolean;
  readonly withoutJti?: boolean;
  /** Signs with another device's key and publishes that key: the thumbprint then differs from the token's `cnf.jkt`. */
  readonly signedBy?: FieldTestDevice;
  readonly tamperedSignature?: boolean;
  /** JOSE header members to set over `typ` and `alg`; `null` removes one. */
  readonly header?: Readonly<Record<string, unknown>>;
  /** Extra members of the published `jwk`, for example `d`. */
  readonly jwkMembers?: Readonly<Record<string, unknown>>;
}

export interface FieldTestDeviceOptions {
  readonly clock?: Clock;
}

/** A test device: an ES256 key that signs DPoP proofs, with options to break each rule. */
export class FieldTestDevice {
  readonly #privateKey: KeyObject;
  readonly #clock: Clock;
  readonly #x: string;
  readonly #y: string;
  readonly jkt: string;

  constructor(opts: FieldTestDeviceOptions = {}) {
    this.#clock = opts.clock ?? systemClock();
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#privateKey = privateKey;
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    this.#x = jwk.x;
    this.#y = jwk.y;
    this.jkt = encodeBase64Url(
      new Uint8Array(
        createHash("sha256")
          .update(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`, "utf8")
          .digest(),
      ),
    );
  }

  /** A valid proof for a request: method, the URL without query, the application nonce (`""` for none) and the token it accompanies. */
  proof(method: string, url: string, nonce: string, token: string, opts: ProofOptions = {}): string {
    const claims: Record<string, unknown> = {
      htm: opts.htm ?? method,
      htu: opts.htu ?? url,
      ath: opts.ath ?? computeDpopAccessTokenHash(token),
      iat: opts.iat ?? Math.floor(Number(this.#clock.now()) / 1000),
      jti: opts.jti ?? randomText(12),
    };
    if (nonce !== "" && opts.withoutNonce !== true) claims["nonce"] = nonce;
    if (opts.withoutJti === true) delete claims["jti"];
    const signer = opts.signedBy ?? this;
    const header: Record<string, unknown> = {
      jwk: { kty: "EC", crv: "P-256", x: signer.#x, y: signer.#y, ...(opts.jwkMembers ?? {}) },
    };
    header["typ"] = "dpop+jwt";
    header["alg"] = "ES256";
    apply(header, opts.header ?? {});
    const h = b64(header);
    const p = b64(claims);
    const sig = new Uint8Array(
      cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), { key: signer.#privateKey, dsaEncoding: "ieee-p1363" }),
    );
    if (opts.tamperedSignature === true) sig[10] = (sig[10] ?? 0) ^ 1;
    return `${h}.${p}.${encodeBase64Url(sig)}`;
  }
}

/** What `fieldRequest` puts in the token; every field has a test default. */
export interface FieldTestPrincipal {
  readonly workerId?: string;
  readonly workerCode?: string;
  readonly name?: string;
  readonly clientId?: string;
  readonly clientIdentifier?: string;
  readonly deviceId?: string;
  readonly deviceMode?: string;
  readonly sessionId?: string;
  readonly amr?: readonly string[];
  readonly authTimeSec?: number;
  readonly appCode?: string;
  readonly test?: boolean;
  /** Mints `linked_principal_id`; the claim is left out when unset. */
  readonly linkedPrincipalId?: string;
  readonly actor?: { readonly id: string; readonly type: string; readonly name: string };
}

export interface FieldRequestOptions {
  readonly verifier: FieldTokens;
  readonly provider: FieldTestProvider;
  readonly device: FieldTestDevice;
  /** Default: the provider's clock. */
  readonly clock?: Clock;
  /** The application's `APP_ENV`; `fieldRequest` is refused unless it is `test`, as in Go and Java. */
  readonly appEnv: string;
}

/**
 * The `Authorization` and `DPoP` headers of a field-worker request to a route under test: a token
 * for `principal` (the verifier's application and issuer), bound to the device's key, and a proof
 * for `method` and `path` with a current application nonce. Throws unless `appEnv` is `test`.
 */
export function fieldRequest(
  opts: FieldRequestOptions,
  method: string,
  path: string,
  principal: FieldTestPrincipal = {},
): Readonly<Record<string, string>> {
  if (opts.appEnv !== "test") {
    throw new Error(`fieldRequest is allowed only when APP_ENV is 'test' (it is '${opts.appEnv}')`);
  }
  const clock = opts.clock ?? opts.provider.clock;
  const nowSec = Math.floor(Number(clock.now()) / 1000);
  const p = principal;
  const claims: Record<string, unknown> = {
    iss: opts.verifier.issuer,
    aud: p.appCode ?? opts.verifier.appCode,
    sub: p.workerId ?? "fwu_TEST1",
    worker_code: p.workerCode ?? "W001",
    name: p.name ?? "Test Worker",
    client_id: p.clientId ?? "clt_TEST",
    client_identifier: p.clientIdentifier ?? "test-client",
    device_id: p.deviceId ?? "fwd_TEST1",
    device_mode: p.deviceMode ?? "PERSONAL",
    sid: p.sessionId ?? "fws_TEST1",
    amr: p.amr !== undefined && p.amr.length > 0 ? [...p.amr] : ["pin"],
    auth_time: p.authTimeSec ?? nowSec,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + 600,
    cnf: { jkt: opts.device.jkt },
  };
  if (p.deviceMode === "UNENROLLED" && p.deviceId === undefined) claims["device_id"] = null;
  if (p.actor !== undefined) claims["act"] = { sub: p.actor.id, typ: p.actor.type, name: p.actor.name };
  if (p.test === true) claims["test"] = true;
  if (p.linkedPrincipalId !== undefined && p.linkedPrincipalId !== "") {
    claims["linked_principal_id"] = p.linkedPrincipalId;
  }
  const token = opts.provider.fieldToken(claims);
  const target = path.split("?")[0] ?? path;
  return {
    Authorization: `DPoP ${token}`,
    DPoP: opts.device.proof(method, `${opts.verifier.publicBaseUrl}${target}`, opts.verifier.nonce(), token),
  };
}

/** A current application nonce, as the `DPoP-Nonce` header of a first 401 would give. */
export function fieldNonce(verifier: FieldTokens): string {
  return verifier.nonce();
}

/** Reads the application nonce a response carries (what a client does after a first 401 `use_dpop_nonce`). */
export function nonceFrom(headers: Headers): string | undefined {
  const v = headers.get("DPoP-Nonce");
  return v !== null && v !== "" ? v : undefined;
}
