import { err, ok, type Result } from "@seroni/core";

/** The longest canonical resource URI the platform stores (MCP contract section 4.4). */
export const MAX_RESOURCE_LENGTH = 500;

const isLetter = (c: number): boolean => (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isHex = (c: number): boolean => isDigit(c) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46);
const DIGITS = /^[0-9]*$/;
const PATH_PUNCT = "-._~!$&'()*+,;=:@/";

function parseIPv4(s: string): number[] | undefined {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    out.push(n);
  }
  return out;
}

/** Eight 16-bit groups of an IPv6 address, or undefined; no zone. */
function parseIPv6(s: string): number[] | undefined {
  if (!s.includes(":")) return undefined;
  const groups = (part: string, last: boolean): number[] | undefined => {
    if (part === "") return [];
    const items = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as string;
      if (last && i === items.length - 1 && item.includes(".")) {
        const v4 = parseIPv4(item);
        if (v4 === undefined) return undefined;
        out.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number));
      } else if (/^[0-9a-fA-F]{1,4}$/.test(item)) {
        out.push(Number.parseInt(item, 16));
      } else return undefined;
    }
    return out;
  };
  const cut = s.indexOf("::");
  if (cut < 0) {
    const all = groups(s, true);
    return all?.length === 8 ? all : undefined;
  }
  if (s.indexOf("::", cut + 1) >= 0) return undefined;
  const head = groups(s.slice(0, cut), false);
  const tail = groups(s.slice(cut + 2), true);
  if (head === undefined || tail === undefined || head.length + tail.length > 7) return undefined;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost") return true;
  const v4 = parseIPv4(host);
  if (v4 !== undefined) return v4[0] === 127;
  const v6 = parseIPv6(host);
  if (v6 === undefined) return false;
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
  return v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff && (v6[6] as number) >> 8 === 127;
}

function splitAuthority(
  authority: string,
): Result<{ host: string; port: string; ipv6: boolean }, string> {
  const noHost = "has no usable host";
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return err(noHost);
    const host = authority.slice(1, end);
    const after = authority.slice(end + 1);
    if (!host.includes(":") || parseIPv6(host) === undefined) return err(noHost);
    let port = "";
    if (after !== "") {
      if (!after.startsWith(":") || !DIGITS.test(after.slice(1))) return err("has a malformed port");
      port = after.slice(1);
    }
    return ok({ host, port, ipv6: true });
  }
  const colon = authority.indexOf(":");
  const host = colon < 0 ? authority : authority.slice(0, colon);
  const port = colon < 0 ? "" : authority.slice(colon + 1);
  if (host === "" || !/^[A-Za-z0-9._-]+$/.test(host)) return err(noHost);
  if (colon >= 0 && !DIGITS.test(port)) return err("has a malformed port");
  return ok({ host, port, ipv6: false });
}

function checkPath(path: string): string | undefined {
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (isLetter(c) || isDigit(c) || PATH_PUNCT.includes(path.charAt(i))) continue;
    if (c === 0x25 && i + 2 < path.length && isHex(path.charCodeAt(i + 1)) && isHex(path.charCodeAt(i + 2))) {
      i += 2;
      continue;
    }
    return c === 0x25 ? "has a malformed percent-escape" : "has a character in its path that must be percent-encoded";
  }
  return undefined;
}

/**
 * The canonical form of a resource URI (MCP contract section 4.4): the string the platform stores and
 * puts in a resource token's `aud`. Accepts the subset the contract names, so that no URI parser is
 * needed; `conformance/mcp/resource-uris.json` checks every case.
 */
export function canonicalResource(raw: string): Result<string, string> {
  if (raw === "") return err("is empty");
  if (raw.length > 2 * MAX_RESOURCE_LENGTH) return err("is too long");
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f || c === 0x5c) {
      return err("contains a space, a control character, a backslash or a character outside ASCII");
    }
  }
  if (raw.includes("#")) return err("has a fragment");
  if (raw.includes("?")) return err("has a query");
  const sep = raw.indexOf("://");
  const scheme0 = sep < 0 ? "" : raw.slice(0, sep);
  if (sep < 0 || scheme0 === "" || ![...scheme0].every((ch) => isLetter(ch.charCodeAt(0)))) {
    return err("is not an absolute URI with a host");
  }
  const scheme = scheme0.toLowerCase();
  const rest = raw.slice(sep + 3);
  const slash = rest.indexOf("/");
  const authority = slash < 0 ? rest : rest.slice(0, slash);
  let path = slash < 0 ? "" : rest.slice(slash);
  if (authority.includes("@")) return err("has user information");
  const auth = splitAuthority(authority);
  if (!auth.ok) return err(auth.error);
  const pathProblem = checkPath(path);
  if (pathProblem !== undefined) return err(pathProblem);
  let host = auth.value.host.toLowerCase();
  let port = auth.value.port;
  if (scheme === "http") {
    if (!isLoopbackHost(host)) return err("must use https (http only on localhost, 127.0.0.1 or [::1])");
  } else if (scheme !== "https") {
    return err("must use https");
  }
  if ((scheme === "https" && port === "443") || (scheme === "http" && port === "80")) port = "";
  if (auth.value.ipv6) host = `[${host}]`;
  if (port !== "") host += `:${port}`;
  if (path === "/") path = "";
  const out = `${scheme}://${host}${path}`;
  if (out.length > MAX_RESOURCE_LENGTH) return err("is longer than 500 characters");
  return ok(out);
}
