import { err, ok, type Result } from "@seroni/core";
import type { ClientResponse } from "@seroni/httpclient";
import { isValidSecretName } from "@seroni/secrets";

// ---------------------------------------------------------------------------
// Platform Error Classification (go/logres/platformhttp.go, rust client.rs)
// ---------------------------------------------------------------------------

export type PlatformErrorKind = "not_found" | "rejected" | "forbidden" | "disabled" | "other";

export interface PlatformError {
  readonly kind: PlatformErrorKind;
  readonly status: number;
  readonly code: string;
  readonly serverMessage: string;
  readonly message: string;
}

export function platformError(
  kind: PlatformErrorKind,
  status: number,
  code: string,
  serverMessage: string,
  message: string,
): PlatformError {
  return { kind, status, code, serverMessage, message };
}

export function disabledPlatformError(): PlatformError {
  return {
    kind: "disabled",
    status: 0,
    code: "DISABLED",
    serverMessage: "",
    message: "flowcatalyst platform client is disabled",
  };
}

export function transportPlatformError(message: string): PlatformError {
  return {
    kind: "other",
    status: 0,
    code: "",
    serverMessage: "",
    message,
  };
}

const CLIENT_REFUSAL_MESSAGE = "client is not available to this application";

function cleanPlatformText(raw: string, maxLen: number): string {
  let out = "";
  for (let i = 0; i < raw.length && out.length < maxLen; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += raw[i];
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    }
  }
  return out.trim();
}

export interface InterpretResponseOptions {
  readonly classifyRejected?: boolean;
  readonly expectJson?: boolean;
}

/**
 * Interprets a FlowCatalyst HTTP response into either a decoded JSON payload (or `null` for empty 2xx)
 * or a classified `PlatformError` that never leaks raw secrets or unparsed response bodies.
 */
export function interpretPlatformResponse(
  res: ClientResponse,
  opts: InterpretResponseOptions = {},
): Result<unknown, PlatformError> {
  const classifyRejected = opts.classifyRejected ?? true;
  const expectJson = opts.expectJson ?? true;

  if (res.status >= 200 && res.status < 300) {
    if (res.bodyBytes.byteLength === 0) {
      return ok(null);
    }
    const text = res.bodyText().trim();
    if (text.length === 0) {
      return ok(null);
    }
    if (!expectJson) {
      return ok(text);
    }
    try {
      return ok(JSON.parse(text) as unknown);
    } catch {
      return err(
        platformError(
          "other",
          res.status,
          "",
          "",
          `the platform answered ${res.status} with something that is not JSON`,
        ),
      );
    }
  }

  let code = "";
  let serverMessage = "";
  if (res.bodyBytes.byteLength > 0) {
    try {
      const parsed = JSON.parse(res.bodyText()) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const rawErr = obj["error"];
        if (typeof rawErr === "string") {
          code = cleanPlatformText(rawErr, 80);
        } else if (rawErr !== null && typeof rawErr === "object" && !Array.isArray(rawErr)) {
          const nested = (rawErr as Record<string, unknown>)["code"];
          if (typeof nested === "string") {
            code = cleanPlatformText(nested, 80);
          }
        }
        if (code.length === 0 && typeof obj["code"] === "string") {
          code = cleanPlatformText(obj["code"], 80);
        }
        if (typeof obj["message"] === "string") {
          serverMessage = cleanPlatformText(obj["message"], 300);
        }
      }
    } catch {
      // Non-JSON error body: keep code and serverMessage empty, never echo raw body
    }
  }

  let kind: PlatformErrorKind;
  if (res.status === 404) {
    kind = "not_found";
  } else if (res.status === 403) {
    const isDomainReject =
      classifyRejected &&
      ((code.length > 0 && code.toUpperCase() !== "FORBIDDEN") ||
        serverMessage.toLowerCase() === CLIENT_REFUSAL_MESSAGE);
    kind = isDomainReject ? "rejected" : "forbidden";
  } else if (res.status === 400 || res.status === 409 || res.status === 422) {
    kind = classifyRejected ? "rejected" : "other";
  } else if (res.status >= 500 && res.status <= 599 && classifyRejected && code === "INVITE_DELIVERY_FAILED") {
    kind = "rejected";
  } else {
    kind = "other";
  }

  const message =
    code.length > 0
      ? `the platform answered ${res.status} ${code}`
      : `the platform answered ${res.status}`;

  return err(platformError(kind, res.status, code, serverMessage, message));
}

// ---------------------------------------------------------------------------
// X-On-Behalf-Of Sanitization (platform-config.md §2)
// ---------------------------------------------------------------------------

const MAX_ON_BEHALF_OF_LEN = 256;

/**
 * Sanitizes a principal identifier for the `X-On-Behalf-Of` header per `platform-config.md` §2:
 * printable ASCII only (`0x20..0x7e`), control and non-ASCII characters removed, trimmed,
 * at most 256 characters, omitted (`undefined`) when nothing is left.
 */
export function sanitizeOnBehalfOf(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      cleaned += raw[i];
    }
  }
  const trimmed = cleaned.trim().slice(0, MAX_ON_BEHALF_OF_LEN).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// ---------------------------------------------------------------------------
// Validation Rules (platform-config.md §§3-4, F4)
// ---------------------------------------------------------------------------

const CONFIG_SECTION_RE = /^[a-z][a-z0-9-]{0,63}$/;
const PLATFORM_CLIENT_REF_RE =
  /^(clt_[A-Za-z0-9]{1,60}|[A-Za-z0-9]([A-Za-z0-9-]{0,98}[A-Za-z0-9])?)$/;
const CLIENT_ALIAS_VALUE_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** Validates a platform configuration section name (`[a-z][a-z0-9-]{0,63}`). */
export function isValidPlatformConfigSection(section: string): boolean {
  return CONFIG_SECTION_RE.test(section);
}

/** Validates a platform configuration property name (`SecretRef` name rule, F4). */
export function isValidPlatformConfigProperty(property: string): boolean {
  return isValidSecretName(property);
}

/** Validates a platform client reference: stored id (`clt_...`) or client identifier slug. */
export function isValidPlatformClientRef(client: string): boolean {
  return PLATFORM_CLIENT_REF_RE.test(client);
}

// ---------------------------------------------------------------------------
// Bounded Client Alias Cache (platform-config.md §3, §8 F1)
// ---------------------------------------------------------------------------

export const MAX_CLIENT_ALIASES = 10_000;

/**
 * Remembers identifier-to-stored-id pairs (`acme -> clt_0ACME`) learned from platform
 * config listings, set/reveal responses, and feature-flag snapshots, bounded to 10 000 entries.
 */
export class ClientAliasCache {
  readonly #aliases = new Map<string, string>();
  readonly #maxEntries: number;

  constructor(maxEntries: number = MAX_CLIENT_ALIASES) {
    this.#maxEntries = maxEntries;
  }

  learn(requested: string | null | undefined, stored: string | null | undefined): void {
    if (
      !requested ||
      !stored ||
      requested === stored ||
      !CLIENT_ALIAS_VALUE_RE.test(stored)
    ) {
      return;
    }
    if (this.#aliases.has(requested) || this.#aliases.size < this.#maxEntries) {
      this.#aliases.set(requested, stored);
    }
  }

  canonical(client: string): string {
    return this.#aliases.get(client) ?? client;
  }

  size(): number {
    return this.#aliases.size;
  }

  clear(): void {
    this.#aliases.clear();
  }
}

// ---------------------------------------------------------------------------
// Platform Permission Wildcard Matching (flowcatalyst.md §2, admin.md §3a)
// ---------------------------------------------------------------------------

/**
 * Matches a granted permission (which may contain `*` segment wildcards or trailing `*`)
 * against a required concrete permission, following the FlowCatalyst permission rule.
 */
export function permissionMatches(granted: string, required: string): boolean {
  const g = granted.trim().toLowerCase();
  const r = required.trim().toLowerCase();
  if (g.length === 0 || r.length === 0) return false;
  if (g === r || g === "*") return true;

  const gParts = g.split(":");
  const rParts = r.split(":");

  if (gParts.length === rParts.length) {
    for (let i = 0; i < gParts.length; i++) {
      if (gParts[i] !== "*" && gParts[i] !== rParts[i]) {
        return false;
      }
    }
    return true;
  }

  // Trailing wildcard (e.g. "orders:admin:*" matching "orders:admin:platform-config:view")
  if (gParts.length < rParts.length && gParts[gParts.length - 1] === "*") {
    for (let i = 0; i < gParts.length - 1; i++) {
      if (gParts[i] !== "*" && gParts[i] !== rParts[i]) {
        return false;
      }
    }
    return true;
  }

  return false;
}

export function hasPermission(held: readonly string[], required: string): boolean {
  for (const h of held) {
    if (permissionMatches(h, required)) return true;
  }
  return false;
}
