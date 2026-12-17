import { ok, systemClock, type Clock, type Result } from "@seroni/core";
import type { SessionStore } from "./sessions.ts";
import { javaInstant } from "./sessions.ts";

/**
 * Who signed in, as the platform described them (Go: `auth.Principal`). Roles are kept apart from
 * permissions: permissions come from the application's mapping on each request.
 */
export interface AuthPrincipal {
  readonly id: string;
  readonly kind: "USER" | "SERVICE";
  readonly name?: string;
  readonly email?: string;
  /** `ANCHOR`, `PARTNER` or `CLIENT`; absent when the token had none. */
  readonly tier?: string;
  /** Platform id of the principal's own client (the `client_id` claim). */
  readonly homeClient?: string;
  readonly clients: readonly string[];
  readonly applications: readonly string[];
  readonly roles: readonly string[];
  /** The permissions a bearer access token carries (the `scope` claim); empty for a browser session. */
  readonly scopes: readonly string[];
}

/** A browser session as stored (contract 6.1). */
export interface SessionRecord {
  readonly principal: AuthPrincipal;
  readonly authTimeMs: number;
  readonly createdAtMs: number;
  readonly lastSeenAtMs: number;
  readonly absoluteUntilMs: number;
}

/** A login in flight (contract 6.2). */
export interface LoginRecord {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly createdAtMs: number;
}

export interface LiveSession {
  readonly record: SessionRecord;
  readonly handle: string;
  readonly handleChanged: boolean;
  readonly idleExpiresAtMs: number;
}

export const LOGIN_LIFETIME_MS = 10 * 60 * 1000;

/** Same-origin path check of contract 4.1. */
export function isSameOriginPath(v: string): boolean {
  if (v === "" || v.length > 2048 || !v.startsWith("/") || v.startsWith("//")) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c === 0x5c || c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The stored JSON of a session; key names and order are those of the Go store. */
export function encodeSession(r: SessionRecord): string {
  const p = r.principal;
  return JSON.stringify({
    v: 1,
    principal: {
      id: p.id,
      kind: p.kind,
      ...(p.name !== undefined && p.name !== "" ? { name: p.name } : {}),
      ...(p.email !== undefined && p.email !== "" ? { email: p.email } : {}),
    },
    ...(p.tier !== undefined && p.tier !== "" ? { tier: p.tier } : {}),
    ...(p.homeClient !== undefined && p.homeClient !== "" ? { homeClient: p.homeClient } : {}),
    clients: [...p.clients],
    applications: [...p.applications],
    roles: [...p.roles],
    authTime: javaInstant(r.authTimeMs),
    createdAt: javaInstant(r.createdAtMs),
    lastSeenAt: javaInstant(r.lastSeenAtMs),
    absoluteExpiresAt: javaInstant(r.absoluteUntilMs),
  });
}

/** Lenient reading, as Go's: unknown members are ignored and non-text array elements dropped. */
export function decodeSession(raw: string): SessionRecord | null {
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    o = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const pr = o["principal"];
  if (o["v"] !== 1 || typeof pr !== "object" || pr === null) return null;
  const p = pr as Record<string, unknown>;
  const id = typeof p["id"] === "string" ? p["id"] : "";
  if (id.trim() === "") return null;
  const kind = p["kind"] === "SERVICE" ? "SERVICE" : "USER";
  const times: number[] = [];
  for (const k of ["authTime", "createdAt", "lastSeenAt", "absoluteExpiresAt"]) {
    const v = o[k];
    const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
    if (!Number.isFinite(t)) return null;
    times.push(t);
  }
  const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
  const name = str(p["name"]);
  const email = str(p["email"]);
  const tier = str(o["tier"]);
  const homeClient = str(o["homeClient"]);
  return {
    principal: {
      id,
      kind,
      ...(name !== undefined ? { name } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(tier !== undefined ? { tier } : {}),
      ...(homeClient !== undefined ? { homeClient } : {}),
      clients: texts(o["clients"]),
      applications: texts(o["applications"]),
      roles: texts(o["roles"]),
      scopes: [],
    },
    authTimeMs: times[0]!,
    createdAtMs: times[1]!,
    lastSeenAtMs: times[2]!,
    absoluteUntilMs: times[3]!,
  };
}

export function encodeLogin(l: LoginRecord): string {
  return JSON.stringify({
    v: 1,
    state: l.state,
    nonce: l.nonce,
    codeVerifier: l.codeVerifier,
    returnTo: l.returnTo,
    createdAt: javaInstant(l.createdAtMs),
  });
}

export function decodeLogin(raw: string): LoginRecord | null {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const created = typeof o["createdAt"] === "string" ? Date.parse(o["createdAt"]) : Number.NaN;
    const state = o["state"];
    const nonce = o["nonce"];
    const verifier = o["codeVerifier"];
    const returnTo = o["returnTo"];
    if (
      o["v"] !== 1 ||
      !Number.isFinite(created) ||
      typeof state !== "string" || state === "" ||
      typeof nonce !== "string" || nonce === "" ||
      typeof verifier !== "string" || verifier === "" ||
      typeof returnTo !== "string" || !isSameOriginPath(returnTo)
    ) {
      return null;
    }
    return { state, nonce, codeVerifier: verifier, returnTo, createdAtMs: created };
  } catch {
    return null;
  }
}

export interface SessionManagerOptions {
  readonly clock?: Clock;
  /** Idle timeout in milliseconds (default 30 minutes). */
  readonly idleMs?: number;
  /** Absolute lifetime in milliseconds (default 8 hours). */
  readonly absoluteMs?: number;
}

/**
 * Sessions and login records in a store (contract 6): the JSON shapes, the idle and absolute
 * timeouts, and when `lastSeenAt` is written back.
 */
export class SessionManager {
  readonly store: SessionStore;
  readonly #clock: Clock;
  readonly idleMs: number;
  readonly absoluteMs: number;
  readonly #touchAfterMs: number;

  constructor(store: SessionStore, opts: SessionManagerOptions = {}) {
    this.store = store;
    this.#clock = opts.clock ?? systemClock();
    this.idleMs = opts.idleMs ?? 30 * 60_000;
    this.absoluteMs = opts.absoluteMs ?? 8 * 3_600_000;
    this.#touchAfterMs = Math.min(this.idleMs / 2, 60_000);
  }

  now(): number {
    return Number(this.#clock.now());
  }

  /** The earlier of the absolute and the idle expiry. */
  idleExpiry(r: SessionRecord): number {
    return Math.min(r.lastSeenAtMs + this.idleMs, r.absoluteUntilMs);
  }

  async createSession(p: AuthPrincipal, authTimeMs: number): Promise<Result<string, string>> {
    const now = this.now();
    const record: SessionRecord = {
      principal: { ...p, scopes: [] },
      authTimeMs,
      createdAtMs: now,
      lastSeenAtMs: now,
      absoluteUntilMs: now + this.absoluteMs,
    };
    return this.store.create("session", encodeSession(record), this.idleExpiry(record));
  }

  /** Reads a session, deleting it when a timeout has passed and writing `lastSeenAt` back when due. */
  async session(handle: string): Promise<Result<LiveSession | null, string>> {
    const raw = await this.store.read("session", handle);
    if (!raw.ok) return raw;
    if (raw.value === null) return ok(null);
    const record = decodeSession(raw.value);
    const now = this.now();
    if (record === null || now >= record.absoluteUntilMs || now >= record.lastSeenAtMs + this.idleMs) {
      const del = await this.store.delete("session", handle);
      return del.ok ? ok(null) : del;
    }
    if (now - record.lastSeenAtMs >= this.#touchAfterMs) {
      const touched: SessionRecord = { ...record, lastSeenAtMs: now };
      const next = await this.store.update("session", handle, encodeSession(touched), this.idleExpiry(touched));
      if (!next.ok) return next;
      return ok({
        record: touched,
        handle: next.value,
        handleChanged: next.value !== handle,
        idleExpiresAtMs: this.idleExpiry(touched),
      });
    }
    return ok({ record, handle, handleChanged: false, idleExpiresAtMs: this.idleExpiry(record) });
  }

  async deleteSession(handle: string): Promise<Result<void, string>> {
    return this.store.delete("session", handle);
  }

  async createLogin(l: LoginRecord): Promise<Result<string, string>> {
    return this.store.create("login", encodeLogin(l), l.createdAtMs + LOGIN_LIFETIME_MS);
  }

  /** Reads and deletes a login record: it completes once. */
  async takeLogin(handle: string): Promise<Result<LoginRecord | null, string>> {
    const raw = await this.store.take("login", handle);
    if (!raw.ok) return raw;
    return ok(raw.value === null ? null : decodeLogin(raw.value));
  }
}
