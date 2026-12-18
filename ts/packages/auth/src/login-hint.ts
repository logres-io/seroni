// The remembered login hint (Go auth/cookies.go, Java Cookies, Rust routes.rs): after a sign-in the person's email
// stays in a cookie for 30 days, so that when the session expires the next /auth/login sends it to the platform as
// login_hint and the person is not asked which account again. prompt=select_account (switch account) leaves it out;
// logout clears it.

/** How long the hint cookie lives, in seconds: 30 days. */
export const LOGIN_HINT_LIFETIME_SEC = 30 * 24 * 60 * 60;

const UTF8 = new TextEncoder();
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Go's strings.TrimSpace (unicode.IsSpace), which, unlike `trim`, keeps U+FEFF. */
function trimSpace(s: string): string {
  return s.replace(/^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, "");
}

/**
 * An email-shaped login hint, or "" for none: trimmed and lower-cased (ASCII, as Rust), at most 320 bytes, no
 * control character or space, exactly one `@` with something on each side.
 */
export function sanitizeLoginHint(raw: string): string {
  const s = trimSpace(raw).replace(/[A-Z]+/g, (c) => c.toLowerCase());
  if (s === "" || UTF8.encode(s).length > 320) return "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return "";
  }
  const at = s.indexOf("@");
  if (at <= 0 || at >= s.length - 1 || s.indexOf("@", at + 1) >= 0) return "";
  return s;
}

/** The interactive prompts forwarded to the platform: `select_account` and `login`; anything else is none. */
export function sanitizePrompt(raw: string | undefined): "select_account" | "login" | undefined {
  const p = trimSpace(raw ?? "");
  return p === "select_account" || p === "login" ? p : undefined;
}

/** The cookie's value: the hint in base64url without padding. */
export function encodeLoginHint(email: string): string {
  return Buffer.from(email, "utf8").toString("base64url");
}

/** The hint a cookie holds, or "" when it is absent, too long, not base64url, not UTF-8 or not an email. */
export function decodeLoginHint(raw: string): string {
  if (raw === "" || raw.length > 512 || !/^[A-Za-z0-9_-]*$/.test(raw) || raw.length % 4 === 1) return "";
  try {
    return sanitizeLoginHint(STRICT_UTF8.decode(Buffer.from(raw, "base64url")));
  } catch {
    return "";
  }
}
