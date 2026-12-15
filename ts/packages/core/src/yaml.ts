import { err, ok, type Result } from "./result.ts";

export type YamlValue =
  | null
  | string
  | number
  | boolean
  | readonly YamlValue[]
  | { readonly [key: string]: YamlValue };

export interface YamlObject {
  readonly [key: string]: YamlValue;
}

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (i === 0 || line[i - 1] !== "\\") {
        inDouble = !inDouble;
      }
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || line[i - 1] === " " || line[i - 1] === "\t") {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depthBrace = 0;
  let depthBracket = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle) {
      if (i === 0 || input[i - 1] !== "\\") {
        inDouble = !inDouble;
      }
      current += ch;
    } else if (!inSingle && !inDouble) {
      if (ch === "{") depthBrace++;
      else if (ch === "}") depthBrace--;
      else if (ch === "[") depthBracket++;
      else if (ch === "]") depthBracket--;
      else if (ch === delimiter && depthBrace === 0 && depthBracket === 0) {
        parts.push(current);
        current = "";
        continue;
      }
      current += ch;
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function findKeyColon(line: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (i === 0 || line[i - 1] !== "\\") {
        inDouble = !inDouble;
      }
    } else if (ch === ":" && !inSingle && !inDouble) {
      const next = line[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return i;
      }
    }
  }
  return -1;
}

function unquoteScalar(raw: string): Result<string, string> {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (typeof parsed === "string") return ok(parsed);
    } catch {
      return err(`Invalid double-quoted string: ${s}`);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return ok(s.slice(1, -1).replace(/''/g, "'"));
  }
  return ok(s);
}

function parseScalarOrFlow(raw: string): Result<YamlValue, string> {
  const s = raw.trim();
  if (s.length === 0 || s === "~" || s === "null") {
    return ok(null);
  }
  if (s.startsWith('"') || s.startsWith("'")) {
    return unquoteScalar(s);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (inner.length === 0) return ok([]);
    const items = splitTopLevel(inner, ",");
    const out: YamlValue[] = [];
    for (const item of items) {
      const parsed = parseScalarOrFlow(item);
      if (!parsed.ok) return parsed;
      out.push(parsed.value);
    }
    return ok(out);
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (inner.length === 0) return ok({});
    const entries = splitTopLevel(inner, ",");
    const obj: Record<string, YamlValue> = {};
    for (const entry of entries) {
      const trimmed = entry.trim();
      if (trimmed.length === 0) continue;
      const colonIdx = findKeyColon(trimmed);
      if (colonIdx < 0) {
        return err(`Invalid flow mapping entry: ${trimmed}`);
      }
      const keyRes = unquoteScalar(trimmed.slice(0, colonIdx));
      if (!keyRes.ok) return keyRes;
      const key = keyRes.value;
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        return err(`Duplicate YAML key '${key}'`);
      }
      const valRes = parseScalarOrFlow(trimmed.slice(colonIdx + 1));
      if (!valRes.ok) return valRes;
      obj[key] = valRes.value;
    }
    return ok(obj);
  }
  if (s === "true") return ok(true);
  if (s === "false") return ok(false);
  if (/^[+-]?\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n)) return ok(n);
  }
  if (/^[+-]?\d+\.\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return ok(n);
  }
  return ok(s);
}

interface RawLine {
  readonly lineNo: number;
  readonly indent: number;
  readonly text: string;
}

/**
 * Strict, zero-dependency YAML subset parser for Seroni configuration files.
 * Refuses duplicate keys in the same mapping (matching Rust/TypeScript design).
 */
export function parseYaml(input: string): Result<YamlObject, string> {
  const rawLines = input.split(/\r?\n/);
  const lines: RawLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const stripped = stripComment(rawLines[i] ?? "");
    if (stripped.trim().length === 0) continue;
    let indent = 0;
    while (indent < stripped.length && stripped[indent] === " ") {
      indent++;
    }
    if (stripped[indent] === "\t") {
      return err(`Line ${i + 1}: tabs are not allowed for YAML indentation`);
    }
    lines.push({ lineNo: i + 1, indent, text: stripped.slice(indent).trimEnd() });
  }

  if (lines.length === 0) {
    return ok({});
  }

  let idx = 0;

  function parseBlock(minIndent: number): Result<YamlValue, string> {
    const first = lines[idx];
    if (!first || first.indent < minIndent) {
      return ok(null);
    }
    if (first.text.startsWith("- ") || first.text === "-") {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent: number): Result<readonly YamlValue[], string> {
    const items: YamlValue[] = [];
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        return err(`Line ${line.lineNo}: unexpected indentation in sequence`);
      }
      if (!line.text.startsWith("- ") && line.text !== "-") break;
      const rest = line.text === "-" ? "" : line.text.slice(2).trim();
      idx++;
      if (rest.length === 0) {
        const nextLine = lines[idx];
        if (nextLine && nextLine.indent > seqIndent) {
          const child = parseBlock(nextLine.indent);
          if (!child.ok) return child;
          items.push(child.value);
        } else {
          items.push(null);
        }
      } else {
        const val = parseScalarOrFlow(rest);
        if (!val.ok) return err(`Line ${line.lineNo}: ${val.error}`);
        items.push(val.value);
      }
    }
    return ok(items);
  }

  function parseMapping(mapIndent: number): Result<YamlObject, string> {
    const obj: Record<string, YamlValue> = {};
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        return err(`Line ${line.lineNo}: unexpected indentation`);
      }
      if (line.text.startsWith("- ") || line.text === "-") {
        return err(`Line ${line.lineNo}: unexpected sequence item inside mapping`);
      }
      const colonIdx = findKeyColon(line.text);
      if (colonIdx < 0) {
        return err(`Line ${line.lineNo}: expected 'key: value' mapping entry`);
      }
      const keyRes = unquoteScalar(line.text.slice(0, colonIdx));
      if (!keyRes.ok) return err(`Line ${line.lineNo}: ${keyRes.error}`);
      const key = keyRes.value;
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        return err(`Line ${line.lineNo}: duplicate key '${key}'`);
      }
      const rest = line.text.slice(colonIdx + 1).trim();
      idx++;
      if (rest.length > 0) {
        const valRes = parseScalarOrFlow(rest);
        if (!valRes.ok) return err(`Line ${line.lineNo}: ${valRes.error}`);
        obj[key] = valRes.value;
      } else {
        const nextLine = lines[idx];
        if (nextLine && nextLine.indent > mapIndent) {
          const child = parseBlock(nextLine.indent);
          if (!child.ok) return child;
          obj[key] = child.value;
        } else {
          obj[key] = null;
        }
      }
    }
    return ok(obj);
  }

  const root = parseBlock(lines[0]!.indent);
  if (!root.ok) return root;
  if (root.value === null || typeof root.value !== "object" || Array.isArray(root.value)) {
    return err("Root YAML document must be a mapping");
  }
  return ok(root.value as YamlObject);
}
