import { nodeFileSystem, type FileSystemPort, type Result, type StartupError } from "@seroni/core";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** What holds the tool list: the `McpDeclared` of `mcpModule`, or anything that writes it. */
export interface ToolsSource {
  toolsDocument(): Result<string, StartupError>;
}

export interface ToolsCommittedOptions {
  readonly fs?: FileSystemPort;
  /** Write the file instead of comparing (the way to accept a change); default: the environment variable `MCP_UPDATE` is `true` or `1`. */
  readonly update?: boolean;
  readonly writeFile?: (path: string, text: string) => Promise<void>;
}

function firstDifference(committed: string, generated: string): string {
  const a = committed.split("\n");
  const b = generated.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? "(end of file)";
    const y = b[i] ?? "(end of file)";
    if (x !== y) return `line ${i + 1}:\n- ${x}\n+ ${y}`;
  }
  return "";
}

function updateRequested(): boolean {
  const v = process.env["MCP_UPDATE"];
  return v !== undefined && (v.toLowerCase() === "true" || v === "1");
}

/**
 * Fails (throws) unless the committed tool list equals the one the declarations give, so that a new
 * tool, or a changed field an agent sends, shows up in review as a change to that file (MCP
 * contract section 7). Run with `MCP_UPDATE=1` (or `update: true`) to write the file instead, then
 * review the diff and commit it. The bytes are those `mcp-tools` prints: tab-indented, a final newline.
 *
 * ```ts
 * it("the committed tool list is current", async () => {
 *   await assertToolsCommitted(app.declared, "web/mcp-tools.json");
 * });
 * ```
 */
export async function assertToolsCommitted(source: ToolsSource, file: string, options: ToolsCommittedOptions = {}): Promise<void> {
  const doc = source.toolsDocument();
  if (!doc.ok) {
    throw new Error(`the tools cannot be listed:\n${doc.error.problems.map((p) => `  - ${p.message}`).join("\n")}`);
  }
  const write =
    options.writeFile ??
    (async (path: string, text: string): Promise<void> => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    });
  if (options.update ?? updateRequested()) {
    await write(file, doc.value);
    return;
  }
  const committed = await (options.fs ?? nodeFileSystem()).readText(file);
  if (!committed.ok) {
    throw new Error(
      committed.error === "not-found"
        ? `${file} does not exist; write it with the mcp-tools command (mcp-tools --out ${file}) or run this test with MCP_UPDATE=1, then commit it`
        : `cannot read ${file}: ${committed.error}`,
    );
  }
  if (committed.value !== doc.value) {
    throw new Error(
      `${file} is stale: the tools or their operations changed and the list was not regenerated (run with MCP_UPDATE=1 or the mcp-tools command, then commit)\n${firstDifference(committed.value, doc.value)}`,
    );
  }
}
