import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

// An application outside this repository extends the presets by package name, not by a relative path to
// this checkout. The test builds such a consumer (node_modules/@seroni/nuxt-ui is a symlink, as `link:`
// makes it) and asks tsc what its tsconfig resolves to.

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = join(pkg, "node_modules/.bin/tsc");
let app: string;

beforeAll(() => {
  app = mkdtempSync(join(tmpdir(), "fc-tsconfig-"));
  mkdirSync(join(app, "node_modules/@seroni"), { recursive: true });
  symlinkSync(pkg, join(app, "node_modules/@seroni/nuxt-ui"), "dir");
  symlinkSync(join(pkg, "../api-runtime"), join(app, "node_modules/@seroni/api-runtime"), "dir");
  mkdirSync(join(app, "src"));
  writeFileSync(join(app, "src/a.ts"), "export const a = 1;\n");
});
afterAll(() => {
  rmSync(app, { recursive: true, force: true });
});

const ShownConfig = z.object({ compilerOptions: z.record(z.string(), z.unknown()) });

function show(project: string): Record<string, unknown> {
  return ShownConfig.parse(JSON.parse(execFileSync(tsc, ["--showConfig", "-p", project], { encoding: "utf8" }))).compilerOptions;
}

function resolved(config: object): Record<string, unknown> {
  writeFileSync(join(app, "tsconfig.json"), JSON.stringify(config));
  return show(app);
}

describe("tsconfig presets, extended by package name", () => {
  it("@seroni/nuxt-ui/tsconfig.base.json gives the strict settings", () => {
    const o = resolved({ extends: "@seroni/nuxt-ui/tsconfig.base.json", include: ["src/**/*.ts"] });
    expect(o["strict"]).toBe(true);
    expect(o["exactOptionalPropertyTypes"]).toBe(true);
    expect(o["verbatimModuleSyntax"]).toBe(true);
    expect(o["noUncheckedIndexedAccess"]).toBe(true);
  });

  it("@seroni/nuxt-ui/tsconfig.generated-client.json is the strict base without exactOptionalPropertyTypes", () => {
    const o = resolved({
      extends: "@seroni/nuxt-ui/tsconfig.generated-client.json",
      compilerOptions: { outDir: "./out" },
      include: ["src/**/*.ts"],
    });
    expect(o["exactOptionalPropertyTypes"]).toBe(false);
    expect(o["strict"]).toBe(true);
    expect(o["emitDeclarationOnly"]).toBe(true);
    expect(o["declaration"]).toBe(true);
    expect(o["noEmit"]).toBe(false);
  });

  it("an application can reference the runtime's generated-client project through node_modules", () => {
    // the reference is a path, and a path is the one place a package name cannot be used: this proves the
    // referenced project resolves its own extends when reached through a link
    writeFileSync(
      join(app, "tsconfig.json"),
      JSON.stringify({
        extends: "@seroni/nuxt-ui/tsconfig.base.json",
        compilerOptions: { tsBuildInfoFile: "./node_modules/.tmp/app.tsbuildinfo", types: [] },
        include: ["src/**/*.ts"],
        references: [{ path: "./node_modules/@seroni/api-runtime/tsconfig.generated.json" }],
      }),
    );
    expect(() => execFileSync(tsc, ["--build", app], { encoding: "utf8", stdio: "pipe" })).not.toThrow();
  });

  describe("a consumer that imports @seroni/api-runtime through the link", () => {
    // tsc resolves a symlinked import to its real path, so a reference through node_modules does not
    // cover the files the import pulls in: they are compiled under the application's settings
    function build(referencePath: string): string {
      writeFileSync(join(app, "src/b.ts"), 'import { createApiRuntime } from "@seroni/api-runtime";\nexport const b = createApiRuntime;\n');
      writeFileSync(
        join(app, "tsconfig.json"),
        JSON.stringify({
          extends: "@seroni/nuxt-ui/tsconfig.base.json",
          compilerOptions: { tsBuildInfoFile: "./node_modules/.tmp/app2.tsbuildinfo", types: [] },
          include: ["src/b.ts"],
          references: [{ path: referencePath }],
        }),
      );
      rmSync(join(app, "node_modules/.tmp"), { recursive: true, force: true });
      try {
        execFileSync(tsc, ["--build", app], { encoding: "utf8", stdio: "pipe" });
        return "";
      } catch (error) {
        return error instanceof Error && "stdout" in error ? String(error.stdout) : String(error);
      }
    }

    it("is not covered by a reference through node_modules (the pitfall)", () => {
      expect(build("./node_modules/@seroni/api-runtime/tsconfig.generated.json")).toContain("error TS");
    });

    it("is covered by a reference to the project's real path", () => {
      expect(build(join(realpathSync(join(app, "node_modules/@seroni/api-runtime")), "tsconfig.generated.json"))).toBe("");
    });
  });

  it("the workspace's own ui/tsconfig.base.json is the same settings", () => {
    const own = show(join(pkg, "tsconfig.app.json"));
    expect(own["exactOptionalPropertyTypes"]).toBe(true);
    expect(own["strict"]).toBe(true);
  });
});
