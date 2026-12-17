import { nodeFileSystem, type Command, type FileSystemPort, type Result, type StartupError } from "@seroni/core";
import { writeFile } from "node:fs/promises";
import { emitDocument, type DocumentSpec } from "./emit.ts";

/** Writes the OpenAPI 3.1 document (no database, no secrets, no network), or every problem found. */
export function buildDocument(spec: DocumentSpec): Result<string, StartupError> {
  return emitDocument(spec);
}

export interface CommandIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly writeFile?: (path: string, text: string) => Promise<void>;
}

/**
 * `openapi [--out <file>]`: prints the document or writes it. Run it before the application is
 * built (the declarations are values), so it needs no configuration, database or secrets.
 */
export function openapiCommand(spec: DocumentSpec, io: CommandIo = {}): Command {
  const stdout = io.stdout ?? ((s: string): void => void process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string): void => void process.stderr.write(s));
  const write = io.writeFile ?? ((path: string, text: string): Promise<void> => writeFile(path, text, "utf8"));
  return {
    name: "openapi",
    description: "Write the OpenAPI document of the typed operations",
    async run(args: readonly string[]): Promise<number> {
      const out = args.length === 2 && args[0] === "--out" ? args[1] : undefined;
      if (args.length !== 0 && out === undefined) {
        stdout("usage: openapi [--out <file>]\n");
        return 2;
      }
      const doc = emitDocument(spec);
      if (!doc.ok) {
        stderr(`the OpenAPI document cannot be written: ${doc.error.problems.length} problem(s)\n`);
        for (const p of doc.error.problems) stderr(`  - ${p.message}\n`);
        return 1;
      }
      if (out === undefined) {
        stdout(doc.value);
        return 0;
      }
      try {
        await write(out, doc.value);
      } catch (e: unknown) {
        stderr(`cannot write ${out}: ${e instanceof Error ? e.message : String(e)}\n`);
        return 1;
      }
      return 0;
    },
  };
}

export interface CommittedOptions {
  readonly fs?: FileSystemPort;
  /** Write the file instead of comparing (the way to accept a change). */
  readonly update?: boolean;
  readonly writeFile?: (path: string, text: string) => Promise<void>;
}

function firstDifference(a: string, b: string): string {
  const x = a.split("\n");
  const y = b.split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) {
      return `line ${i + 1}:\n  committed: ${x[i] ?? "(end of file)"}\n  generated: ${y[i] ?? "(end of file)"}`;
    }
  }
  return "no difference";
}

/** Fails (throws) when the committed document is not the one the declarations give: the drift check. */
export async function assertCommitted(spec: DocumentSpec, file: string, options: CommittedOptions = {}): Promise<void> {
  const doc = emitDocument(spec);
  if (!doc.ok) {
    throw new Error(`the OpenAPI document cannot be written:\n${doc.error.problems.map((p) => `  - ${p.message}`).join("\n")}`);
  }
  const write = options.writeFile ?? ((path: string, text: string): Promise<void> => writeFile(path, text, "utf8"));
  if (options.update === true) {
    await write(file, doc.value);
    return;
  }
  const committed = await (options.fs ?? nodeFileSystem()).readText(file);
  if (!committed.ok) {
    throw new Error(
      committed.error === "not-found"
        ? `the committed document ${file} is missing; write it with: openapi --out ${file}`
        : `cannot read ${file}: ${committed.error}`,
    );
  }
  if (committed.value !== doc.value) {
    throw new Error(
      `${file} is not the document the declarations give (${firstDifference(committed.value, doc.value)}); rewrite it with: openapi --out ${file}`,
    );
  }
}

