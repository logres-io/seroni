import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { validJobTypeCode } from "@seroni/usecase";
import { RULES, lintProject } from "../src/index.ts";
import { lintJobTypeCode } from "../src/rules/job-type.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const CLI = path.join(import.meta.dirname, "../dist/cli.js");

describe("the rules", () => {
  const report = lintProject(path.join(FIXTURES, "tsconfig.json"));
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith(".ts"));

  it("every rule has a fixture", () => {
    assert.equal(report.compileErrors, "");
    assert.deepEqual(files.filter((f) => f !== "accepted.ts").sort(), RULES.map((r) => `${r.name}.ts`).sort());
  });

  for (const file of files) {
    it(`${file}: finds what is marked "want:", and nothing else`, () => {
      const want = readFileSync(path.join(FIXTURES, file), "utf8")
        .split("\n")
        .flatMap((text, i) => (/want: ([a-z -]+)$/.exec(text)?.[1] ?? "").split(" ").filter((r) => r !== "").map((rule) => `${i + 1} ${rule}`));
      const got = report.findings.filter((f) => path.basename(f.file) === file).map((f) => `${f.line} ${f.rule}`);
      assert.ok(want.length > 0);
      assert.deepEqual(got.sort(), want.sort());
    });
  }

  it("never repeats the secret, only where it is", () => {
    for (const f of report.findings) assert.ok(!f.message.includes("reveal()"), f.message);
  });
});

describe("the command", () => {
  const run = (cwd: string, ...args: readonly string[]): Promise<{ readonly code: number; readonly out: string }> =>
    new Promise((done) =>
      execFile(process.execPath, [CLI, ...args], { cwd }, (e, out) => done({ code: e === null ? 0 : Number(e.code), out })),
    );

  it("answers 1 and names the place, the rule and the way out; 0 without a finding; 2 on an unknown option", async () => {
    const found = await run(FIXTURES);
    assert.equal(found.code, 1);
    assert.match(found.out, /^injected-clock\.ts:4:3: injected-clock: Date\.now\(\) reads the machine's clock/m);
    assert.match(found.out, /found\. To accept one: \/\/ seroni-lint-ignore/);
    const own = await run(path.join(import.meta.dirname, ".."));
    assert.deepEqual(own, { code: 0, out: "" });
    const wrong = await run(FIXTURES, "--nope");
    assert.equal(wrong.code, 2);
    for (const r of RULES) assert.ok(wrong.out.includes(r.name));
  });

  it("refuses sources that do not compile, and a project that is not there", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "seroni-lint-"));
    try {
      await writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [] }, files: ["a.ts"] }));
      await writeFile(path.join(dir, "a.ts"), 'export const n: number = "x";\n');
      const bad = await run(dir);
      assert.equal(bad.code, 1);
      assert.match(bad.out, /a\.ts\(1,14\): error TS2322/);
      const none = await run(dir, "missing.json");
      assert.equal(none.code, 1);
      assert.match(none.out, /missing\.json/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("the job-type rule's pattern", () => {
  it("accepts and refuses the codes @seroni/usecase does (Go's cases)", () => {
    const codes = [
      "", "orders", "orders:", ":export", "Orders:billing:export", "1orders:export", "orders_x:export",
      "orders:billing:*", "*", "orders:*", "orders::export", "orders:billing:", "orders:bill ing",
      "orders:billing:export\n", "orders:billing/export", "orders:faktura:export-\u00fc", `orders:${"x".repeat(249)}`,
      "orders:export", "orders:billing:export", "orders:Billing.v2_x-y:export", "a:b", `orders:${"x".repeat(248)}`,
    ];
    for (const code of codes) assert.equal(lintJobTypeCode(code), validJobTypeCode(code), JSON.stringify(code));
    assert.equal(codes.filter((c) => validJobTypeCode(c)).length, 5);
  });
});
