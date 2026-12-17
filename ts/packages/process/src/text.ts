/**
 * Orders strings by Unicode code point, which equals Go's byte order on UTF-8. The default
 * JavaScript sort compares UTF-16 code units, so a code point above U+FFFF (a surrogate pair,
 * 0xD800 to 0xDFFF) would sort before U+E000 to U+FFFF. Diagram and graph output must not depend on that.
 */
export function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

export function sortedCodePoints(values: Iterable<string>): string[] {
  return [...values].sort(compareCodePoints);
}

/** Sorted and without adjacent duplicates, like Go's `slices.Sort` followed by `slices.Compact`. */
export function sortedUnique(values: Iterable<string>): string[] {
  const out: string[] = [];
  for (const v of sortedCodePoints(values)) {
    if (out.length === 0 || out[out.length - 1] !== v) out.push(v);
  }
  return out;
}

// Go's unicode.IsSpace. JavaScript's trim() differs: it also strips U+FEFF and keeps U+0085.
const GO_SPACE = new Set<number>([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
  0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/** Go's `strings.TrimSpace`. */
export function goTrimSpace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && GO_SPACE.has(s.charCodeAt(start))) start++;
  while (end > start && GO_SPACE.has(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
}

/** The duration text the platform reads: whole hours, else whole minutes, else seconds; never below `1s`. */
export function formatGoDuration(ms: number): string {
  const secs = Number.isFinite(ms) ? Math.trunc(ms / 1000) : 0;
  if (secs <= 0) return "1s";
  if (secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

/** Go's `%q` for the characters that occur in codes and state names. */
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (c === 7) out += "\\a";
    else if (c === 8) out += "\\b";
    else if (c === 12) out += "\\f";
    else if (c === 10) out += "\\n";
    else if (c === 13) out += "\\r";
    else if (c === 9) out += "\\t";
    else if (c === 11) out += "\\v";
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/**
 * Compact JSON with object keys sorted by code point, the order Go and Rust give the graph.
 * Written by hand because a plain object lists integer-like keys (a state named "10") first.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of sortedCodePoints(Object.keys(rec))) {
      const v = rec[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
