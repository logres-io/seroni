import { keyToEnvName, schemaOf, type DeclaredSetting, type InstanceSectionSpec, type SettingSchema } from "./config.ts";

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

/** What `config-schema [--json]` prints: every declared setting and instance section, never a configured value. */
export function configSchemaText(
  declarations: readonly DeclaredSetting[],
  sections: readonly InstanceSectionSpec[],
  args: readonly string[],
): string {
  const settings = declarations
    .map((d) => ({ module: d.module, ...schemaOf(d.spec) }))
    .sort((a, b) => order(a.key, b.key));
  const instances = sections
    .map((s) => ({
      module: s.module,
      path: s.path,
      capability: s.capability,
      ...(s.noDefault ? { noDefault: true } : {}),
      keys: s.keys.map(schemaOf).sort((a, b) => order(a.key, b.key)),
    }))
    .sort((a, b) => order(a.path, b.path));
  if (args.includes("--json")) {
    return `${JSON.stringify({ settings, ...(instances.length > 0 ? { sections: instances } : {}) })}\n`;
  }
  // the ALSO READ AS column (legacy keys, config-and-code contract section 8a) only when a setting has one
  const alsoRead = settings.some((s) => (s.legacyKeys ?? []).length > 0);
  const row = (key: string, s: SettingSchema, module: string): string[] => [
    key,
    keyToEnvName(key),
    s.type,
    s.hasDefault ? (s.default ?? "") : "-",
    flags(s),
    module,
    ...(alsoRead ? [(s.legacyKeys ?? []).length > 0 ? s.legacyKeys!.join(",") : "-"] : []),
  ];
  return textTable([
    ["KEY", "ENV", "TYPE", "DEFAULT", "FLAGS", "MODULE", ...(alsoRead ? ["ALSO READ AS"] : [])],
    ...settings.map((s) => row(s.key, s, s.module)),
    ...instances.flatMap((sec) => sec.keys.map((k) => row(`${sec.path}.instances.<name>.${k.key}`, k, sec.module))),
  ]);
}
