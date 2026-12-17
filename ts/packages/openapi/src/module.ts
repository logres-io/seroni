import { textTable, type Declarations, type Module } from "@seroni/core";
import { openapiCommand } from "./document.ts";
import type { DocumentSpec } from "./emit.ts";

export const OPENAPI_MODULE_ID = "openapi";

export interface OpenApiDeclared {
  /** The document the `openapi` and `routes` commands print: declare it with the operations, at declaration time. Once. */
  document(spec: DocumentSpec): void;
}

interface RouteRow {
  readonly method: string;
  readonly pattern: string;
  readonly id: string;
  readonly permission: string;
  readonly operatorsOnly: boolean;
}

/**
 * Claims the declaration-phase commands `openapi [--out <file>]` and `routes [--json]` (Go's httpfw does the
 * same): they run before configuration is read, so they need no environment, database or network.
 */
export const OpenApiModule: Module<OpenApiDeclared> = {
  id: OPENAPI_MODULE_ID,
  declare(d: Declarations): OpenApiDeclared {
    let spec: DocumentSpec | undefined;
    // without a document Go prints what is missing (no info), and so does this
    d.declarationCommand("openapi", async (args, out) =>
      openapiCommand(spec ?? { operations: [] }, { stdout: (t) => out.write(t) }).run(args),
    );
    d.declarationCommand("routes", async (args, out) => {
      const rows: RouteRow[] = [...(spec?.operations ?? [])]
        .map((op) => ({
          method: op.method,
          pattern: op.path,
          id: op.id,
          permission: op.permission ?? "",
          operatorsOnly: op.operatorsOnly,
        }))
        .sort((a, b) => (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : a.method < b.method ? -1 : a.method > b.method ? 1 : 0));
      if (args.includes("--json")) {
        out.write(`${JSON.stringify(rows.map((r) => ({ ...r, id: r.id || undefined, permission: r.permission || undefined, operatorsOnly: r.operatorsOnly || undefined })))}\n`);
        return 0;
      }
      const table: string[][] = [["METHOD", "PATTERN", "ID", "PERMISSION", "OPERATORS_ONLY"]];
      for (const r of rows) table.push([r.method, r.pattern, r.id || "-", r.permission || "-", String(r.operatorsOnly)]);
      out.write(textTable(table));
      return 0;
    });
    return {
      document(s) {
        spec = s;
      },
    };
  },
};
