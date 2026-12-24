import { formatGoDuration, keyToEnvName, schemaOf, type DeclaredSetting, type SettingSchema } from "./config.ts";

/** Columns two spaces apart, the last one not padded (the layout of Go's commands). */
export function textTable(rows: readonly (readonly string[])[]): string {
  const widths: number[] = [];
  for (const row of rows) row.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, [...c].length)));
  return rows
    .map((row) =>
      row.map((c, i) => (i === row.length - 1 ? c : c + " ".repeat(widths[i]! + 2 - [...c].length))).join(""),
    )
    .map((line) => `${line}\n`)
    .join("");
}

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface CommandRow {
  readonly name: string;
  readonly module: string;
  readonly phase: "default" | "declaration";
}

/** What `list [--json]` prints: the commands an application has without being built, and `serve`. */
export function listText(commands: readonly CommandRow[], args: readonly string[]): string {
  const rows = commands
    .map((c) => ({ name: c.name, module: c.module, phase: c.phase }))
    .sort((a, b) => order(a.name, b.name));
  if (args.includes("--json")) return `${JSON.stringify(rows)}\n`;
  return textTable([["COMMAND", "PHASE", "MODULE"], ...rows.map((c) => [c.name, c.phase, c.module])]);
}

function flags(s: SettingSchema): string {
  const on = [...(s.required ? ["required"] : []), ...(s.secret ? ["secret"] : [])];
  return on.length === 0 ? "-" : on.join(",");
}

/** What `config-schema [--json | --env]` prints: every declared setting, never a configured value. */
export function configSchemaText(declarations: readonly DeclaredSetting[], args: readonly string[]): string {
  if (args.includes("--env")) return envExampleText(declarations);
  const settings = declarations
    .map((d) => ({ module: d.module, ...schemaOf(d.spec) }))
    .sort((a, b) => order(a.key, b.key));
  if (args.includes("--json")) return `${JSON.stringify({ settings })}\n`;
  // the ALSO READ AS column (legacy keys, config-and-code contract section 8a) only when a setting has one
  const alsoRead = settings.some((s) => (s.legacyKeys ?? []).length > 0);
  const row = (s: SettingSchema, module: string): string[] => [
    s.key,
    keyToEnvName(s.key),
    s.type,
    s.hasDefault ? (s.default ?? "") : "-",
    flags(s),
    module,
    ...(alsoRead ? [(s.legacyKeys ?? []).length > 0 ? s.legacyKeys!.join(",") : "-"] : []),
  ];
  return textTable([
    ["KEY", "ENV", "TYPE", "DEFAULT", "FLAGS", "MODULE", ...(alsoRead ? ["ALSO READ AS"] : [])],
    ...settings.map((s) => row(s, s.module)),
  ]);
}

/** A setting's default as the text of a value in a file: a duration as its largest whole unit, a list comma-separated. */
function defaultText(value: unknown): string {
  if (typeof value === "bigint") {
    const unit = (size: bigint): boolean => value % size === 0n;
    if (value === 0n) return "0s";
    if (unit(3_600_000_000_000n)) return `${value / 3_600_000_000_000n}h`;
    if (unit(60_000_000_000n)) return `${value / 60_000_000_000n}m`;
    if (unit(1_000_000_000n)) return `${value / 1_000_000_000n}s`;
    if (unit(1_000_000n)) return `${value / 1_000_000n}ms`;
    return formatGoDuration(value);
  }
  if (Array.isArray(value)) return value.join(",");
  return String(value);
}

/** A value as the .env format needs it: quoted when it holds a #, a quote, a backslash or a line feed, or has blanks at an end. */
function quoteEnvValue(v: string): string {
  if (v === "" || (v === v.trim() && !/[#"'\\\n]/.test(v))) return v;
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

/**
 * Every declared setting as a commented `.env` line (env-files contract section 9): the description, type, default
 * and legacy names in the comment above it, and the line itself commented out so that copying the file to `.env`
 * sets nothing by accident. A secret is left empty and marked: it belongs in `.env.local` or the environment.
 */
export function envExampleText(declarations: readonly DeclaredSetting[]): string {
  const sorted = [...declarations].sort((a, b) => order(a.spec.key, b.spec.key));
  let out =
    "# Every setting of this application as a NAME=value line, written by the config-schema --env command.\n" +
    "# Copy the lines you need to .env (values for a developer's machine) or .env.local (secrets and personal\n" +
    "# overrides); both are read only when APP_ENV is local or test. A deployment sets environment variables.\n";
  for (const d of sorted) {
    const s = schemaOf(d.spec);
    out += "\n";
    if (s.description !== undefined) out += `# ${s.description}\n`;
    const text = s.hasDefault ? defaultText(d.spec.defaultValue) : "";
    let info = `Type: ${s.type}.`;
    if (s.secret) info += " Secret: give it in .env.local or the environment, never in .env.";
    else if (s.hasDefault) info += ` Default: ${text === "" ? "empty" : text}.`;
    if (s.required) info += " Required.";
    out += `# ${info}\n`;
    if ((s.legacyEnvs ?? []).length > 0) out += `# Also read as: ${s.legacyEnvs!.join(", ")}.\n`;
    out += `# ${s.env}=${!s.secret && s.hasDefault ? quoteEnvValue(text) : ""}\n`;
  }
  return out;
}
