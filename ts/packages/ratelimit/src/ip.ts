/**
 * Pure TypeScript IP literal parser & normalizer for rate-limit keys (zero DNS resolution).
 * - IPv4 -> `ip:<a.b.c.d>`
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) -> `ip:<a.b.c.d>`
 * - IPv6 -> `ip6:<16 lowercase hex chars of first 8 bytes>::/64`
 */

function parseIpv4Bytes(raw: string): readonly [number, number, number, number] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (part.length === 0 || part.length > 3 || !/^\d+$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

function parseIpv6Bytes(raw: string): Uint8Array | null {
  // Reject zone IDs or whitespace
  if (raw.includes("%") || raw.length === 0 || raw.length > 45) return null;
  let input = raw;
  if (input.startsWith("[") && input.endsWith("]")) {
    input = input.slice(1, -1);
  }
  if (!input.includes(":")) return null;

  const doubleColonParts = input.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (side: string, allowTrailingIpv4: boolean): number[] | null => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (!allowTrailingIpv4 || i !== tokens.length - 1) return null;
        const v4 = parseIpv4Bytes(tok);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (tok.length === 0 || tok.length > 4 || !/^[0-9a-fA-F]+$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  let allGroups: number[];
  if (doubleColonParts.length === 1) {
    const g = parseGroups(doubleColonParts[0]!, true);
    if (!g || g.length !== 8) return null;
    allGroups = g;
  } else {
    const left = parseGroups(doubleColonParts[0]!, false);
    const right = parseGroups(doubleColonParts[1]!, true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    allGroups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    bytes[i * 2] = (allGroups[i]! >> 8) & 0xff;
    bytes[i * 2 + 1] = allGroups[i]! & 0xff;
  }
  return bytes;
}

function isIpv4MappedIpv6(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i++) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/**
 * Normalizes an IP literal string into Seroni's rate-limit key format, or returns `null` if invalid.
 */
export function normalizeIpLiteral(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;

  // Strip optional brackets around IPv6 literal (e.g. `[2001:db8::1]`)
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    trimmed = trimmed.slice(1, -1);
    // Brackets are only valid for IPv6
    if (!trimmed.includes(":")) return null;
  }

  // Try IPv4 first
  const v4 = parseIpv4Bytes(trimmed);
  if (v4) {
    return `ip:${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`;
  }

  // Try IPv6
  const v6 = parseIpv6Bytes(trimmed);
  if (v6) {
    if (isIpv4MappedIpv6(v6)) {
      return `ip:${v6[12]}.${v6[13]}.${v6[14]}.${v6[15]}`;
    }
    let prefixHex = "";
    for (let i = 0; i < 8; i++) {
      prefixHex += v6[i]!.toString(16).padStart(2, "0");
    }
    return `ip6:${prefixHex}::/64`;
  }

  return null;
}
