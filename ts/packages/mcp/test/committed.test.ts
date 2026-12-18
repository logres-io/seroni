import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { err, ok, type FileSystemPort } from "@seroni/core";
import { assertToolsCommitted } from "../src/index.ts";
import { startRig, type Rig } from "./rig.ts";

const fsOf = (text: string | undefined): FileSystemPort => ({
  readText: async () => (text === undefined ? err("not-found") : ok(text)),
  readBytes: async () => err("no"),
  exists: async () => text !== undefined,
  listFiles: async () => err("no"),
});

describe("assertToolsCommitted", () => {
  let rig: Rig;
  let dir: string;
  let want: string;
  before(async () => {
    const r = await startRig();
    assert.equal(r.ok, true);
    if (!r.ok) throw new Error("not started");
    rig = r.rig;
    const doc = rig.declared.toolsDocument();
    assert.ok(doc.ok);
    want = doc.ok ? doc.value : "";
    dir = mkdtempSync(join(tmpdir(), "mcp-committed-"));
  });
  after(async () => {
    await rig.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes on the same bytes, a file on disk included", async () => {
    await assertToolsCommitted(rig.declared, "tools.json", { update: false, fs: fsOf(want) });
    const file = join(dir, "same.json");
    writeFileSync(file, want);
    await assertToolsCommitted(rig.declared, file, { update: false });
  });

  it("fails with the first differing line when the file is changed", async () => {
    const changed = want.replace('"readOnlyHint": true', '"readOnlyHint": false');
    assert.notEqual(changed, want);
    await assert.rejects(
      assertToolsCommitted(rig.declared, "tools.json", { update: false, fs: fsOf(changed) }),
      (e: Error) =>
        /^tools\.json is stale: .*MCP_UPDATE=1 or the mcp-tools command, then commit\)\nline \d+:\n- .*"readOnlyHint": false,?\n\+ .*"readOnlyHint": true,?$/s.test(e.message),
    );
    await assert.rejects(assertToolsCommitted(rig.declared, "tools.json", { update: false, fs: fsOf(want.trimEnd()) }), /line \d+:\n- \(end of file\)\n\+ $/);
  });

  it("fails with the rewrite instruction when the file is missing", async () => {
    await assert.rejects(
      assertToolsCommitted(rig.declared, "web/mcp-tools.json", { update: false, fs: fsOf(undefined) }),
      /web\/mcp-tools\.json does not exist; write it with the mcp-tools command \(mcp-tools --out web\/mcp-tools\.json\) or run this test with MCP_UPDATE=1, then commit it/,
    );
  });

  it("writes the bytes mcp-tools writes when asked to update, creating the folder", async () => {
    const file = join(dir, "nested", "mcp-tools.json");
    await assertToolsCommitted(rig.declared, file, { update: true });
    assert.equal(readFileSync(file, "utf8"), want);
    assert.ok(want.startsWith('{\n\t"tools": [\n\t\t{') && want.endsWith("}\n"));
    const out: string[] = [];
    await rig.declared.toolsCommand({ stdout: (s) => void out.push(s) }).run([]);
    assert.equal(out.join(""), want);
  });

  it("MCP_UPDATE=1 rewrites, MCP_UPDATE=true too, and nothing else does", async () => {
    const file = join(dir, "env.json");
    const old = process.env["MCP_UPDATE"];
    try {
      process.env["MCP_UPDATE"] = "no";
      await assert.rejects(assertToolsCommitted(rig.declared, file), /does not exist/);
      assert.equal(existsSync(file), false);
      for (const v of ["1", "TRUE"]) {
        rmSync(file, { force: true });
        process.env["MCP_UPDATE"] = v;
        await assertToolsCommitted(rig.declared, file);
        assert.equal(readFileSync(file, "utf8"), want);
      }
    } finally {
      if (old === undefined) delete process.env["MCP_UPDATE"];
      else process.env["MCP_UPDATE"] = old;
    }
  });

  it("fails when the tools cannot be listed", async () => {
    const broken = { toolsDocument: () => err({ problems: [{ message: "bad tool" }] }) } as never;
    await assert.rejects(assertToolsCommitted(broken, "x.json", { update: false }), /the tools cannot be listed:\n {2}- bad tool/);
  });
});
