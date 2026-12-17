import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Setting, parseDurationNanos, type Module, type SettingSpec } from "@seroni/core";
import { Rec, Str, operation } from "@seroni/openapi";
import { readConformanceJson } from "@seroni/testing";
import { adminPermission, adminSection, declareAdmin, type AdminSection } from "../src/index.ts";
import { boot, code, must, serve, type Caller } from "./helpers.ts";

const acme = code("acme");
const nothing = (): undefined => undefined;

describe("conformance/admin/navigation.json", () => {
  interface Vector {
    readonly application: string;
    readonly sections: readonly { id: string; title: string; path: string; permission: string }[];
    readonly cases: readonly {
      readonly name: string;
      readonly permissions: readonly string[];
      readonly expect: {
        readonly status: number;
        readonly error?: string;
        readonly sections?: readonly string[];
        readonly sectionsDetail?: readonly unknown[];
      };
    }[];
  }
  const v = readConformanceJson<Vector>("admin/navigation.json");
  for (const c of v.cases) {
    it(c.name, async () => {
      const { boot: b } = await boot(nothing, { application: v.application });
      const admin = declareAdmin({ application: code(v.application), sections: v.sections.map(adminSection) });
      const s = await serve(admin, b, []);
      const a = await s.send({ permissions: c.permissions }, "GET", "/api/admin/navigation");
      assert.equal(a.status, c.expect.status, a.text);
      assert.equal(a.code, c.expect.error);
      if (c.expect.status !== 200) return;
      const sections = a.json["sections"] as readonly { id: string }[];
      assert.deepEqual(sections.map((x) => x.id), c.expect.sections);
      if (c.expect.sectionsDetail !== undefined) assert.deepEqual(sections, c.expect.sectionsDetail);
    });
  }
});

describe("conformance/admin/operators-only-area.json", () => {
  interface Vector {
    readonly application: string;
    readonly operations: readonly { method: string; path: string }[];
    readonly gate: readonly {
      readonly name: string;
      readonly tier: string;
      readonly permissions: readonly string[];
      readonly allowed: boolean;
      readonly message?: "permission" | "operators";
      readonly navigation?: readonly string[];
    }[];
  }
  const v = readConformanceJson<Vector>("admin/operators-only-area.json");
  it("refuses everybody but an operator with the permission", async () => {
    const { boot: b } = await boot(nothing, { application: v.application });
    const s = await serve(declareAdmin({ application: code(v.application), operatorsOnly: true }), b, []);
    assert.equal(v.gate.length, 10);
    for (const c of v.gate) {
      const caller: Caller = { permissions: c.permissions, ...(c.tier !== "" ? { tier: c.tier } : {}) };
      for (const op of v.operations) {
        const a = await s.send(caller, op.method, op.path);
        assert.equal(a.status, c.allowed ? 200 : 403, `${c.name}: ${a.text}`);
        if (c.allowed) continue;
        assert.equal(a.code, "FORBIDDEN");
        assert.match(a.message ?? "", c.message === "operators" ? /platform operators/ : /acme:admin:console:view/, c.name);
      }
      if (c.navigation !== undefined) {
        const nav = await s.send(caller, "GET", "/api/admin/navigation");
        assert.deepEqual((nav.json["sections"] as { id: string }[]).map((x) => x.id), c.navigation);
      }
    }
    for (const op of v.operations) assert.equal((await s.send(undefined, op.method, op.path)).status, 401);
  });
});

describe("conformance/admin/config.json", () => {
  interface Declared {
    readonly key: string;
    readonly type: string;
    readonly default?: string;
    readonly required?: boolean;
    readonly description?: string;
  }
  interface Vector {
    readonly application: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly declare: readonly Declared[];
    readonly cases: readonly {
      readonly name: string;
      readonly path: string;
      readonly permissions: readonly string[];
      readonly expect: {
        readonly status: number;
        readonly error?: string;
        readonly body?: Readonly<Record<string, unknown>>;
      };
    }[];
  }
  const v = readConformanceJson<Vector>("admin/config.json");

  interface Builder<T> {
    default(value: T): SettingSpec<T, "present">;
    required(): SettingSpec<T, "present">;
    optional(): SettingSpec<T, "optional">;
  }

  /** TypeScript has no URI setting: a string that holds a URL is shown by the same rules. */
  const demo: Module<void> = {
    id: "demo",
    declare(d) {
      for (const s of v.declare) {
        const text = s.description ?? "";
        const add = <T>(builder: Builder<T>, fallback?: T): void => {
          if (fallback !== undefined) d.setting(builder.default(fallback));
          else if (s.required === true) d.setting(builder.required());
          else d.setting(builder.optional());
        };
        if (s.type === "secret") add(Setting.secret(s.key, text));
        else if (s.type === "duration") add(Setting.duration(s.key, text), must(parseDurationNanos(s.default ?? "")));
        else if (s.type === "integer") add(Setting.integer(s.key, text));
        else if (s.type === "list") add(Setting.stringList(s.key, text));
        else if (s.type === "bool") add(Setting.boolean(s.key, text), s.default === "true");
        else add(Setting.string(s.key, text));
      }
    },
  };
  const withoutType = (x: unknown): unknown => {
    const { type: _, ...rest } = x as Record<string, unknown>;
    return rest;
  };

  for (const c of v.cases) {
    it(c.name, async () => {
      const { boot: b } = await boot((d) => d.module(demo), { application: v.application, env: v.environment });
      const s = await serve(declareAdmin({ application: code(v.application), config: true }), b, []);
      const a = await s.send({ permissions: c.permissions }, "GET", c.path);
      assert.equal(a.status, c.expect.status, a.text);
      assert.equal(a.code, c.expect.error);
      for (const secret of ["DO-NOT-SHOW", "pw999", "token=abc"]) assert.ok(!a.text.includes(secret));
      const want = c.expect.body;
      if (want === undefined) return;
      if (want["key"] !== undefined) return assert.deepEqual(withoutType(a.json), withoutType(want));
      assert.equal(a.json["environment"], want["environment"]);
      assert.equal((a.json["health"] as { ready: boolean }).ready, want["ready"]);
      const got = (a.json["settings"] as { module: string }[]).filter((x) => x.module === "demo");
      assert.deepEqual(got.map(withoutType), (want["settings"] as unknown[]).map(withoutType));
    });
  }

  it("withoutValues shows the state and the source only", async () => {
    const { boot: b } = await boot((d) => d.module(demo), { application: "acme", env: v.environment });
    const s = await serve(declareAdmin({ application: acme, config: { withoutValues: true } }), b, []);
    const a = await s.send({ permissions: ["acme:admin:config:view"] }, "GET", "/api/admin/config/demo.name");
    assert.equal(a.json["value"], undefined);
    assert.equal(a.json["withheld"], true);
    assert.equal(a.json["state"], "SET");
    assert.equal(a.json["source"], "environment variable DEMO_NAME");
  });
});

describe("the registry", () => {
  const op = (id: string, path: string, permission: string, operatorsOnly = false) =>
    operation({
      id,
      method: "GET",
      path,
      tags: ["admin"],
      auth: {
        context: true,
        permission: permission as ReturnType<typeof adminPermission>,
        ...(operatorsOnly ? { operatorsOnly: true as const } : {}),
      },
      response: Rec("Thing", { id: Str() }),
    });
  const section = (over: Partial<AdminSection> = {}): AdminSection =>
    adminSection({
      id: "things",
      title: "Things",
      path: "/admin/things",
      permission: "acme:admin:things:view",
      ...over,
    });

  it("reports every problem of every section at once", async () => {
    const admin = declareAdmin({
      application: acme,
      sections: [
        section({ id: "Bad Id", title: " ", path: "things", permission: "nope" }),
        section({ permission: "other:admin:things:view" }),
        section({ path: "/admin/else" }),
        section({ id: "again", path: "/admin/things" }),
        section({
          id: "ops",
          path: "/admin/ops",
          permission: "acme:admin:ops:view",
          operatorsOnly: true,
          operations: [op("readOps", "/api/admin/ops", "acme:admin:ops:view"), op("outside", "/api/ops", "acme:admin:ops:view", true)],
        }),
      ],
    });
    const { boot: b } = await boot(nothing, { application: "acme" });
    const built = admin.build(b);
    assert.equal(built.ok, false);
    const text = built.ok ? "" : built.error.problems.map((p) => p.message).join("\n");
    for (const want of [/Bad Id/, /title/i, /nope/, /other:admin:things:view/, /'things'/, /\/admin\/things/, /operatorsOnly: true/, /\/api\/admin\//]) {
      assert.match(text, want);
    }
    assert.ok((built.ok ? [] : built.error.problems).length >= 8, text);
  });

  it("an area for operators only names each section that is not", async () => {
    const admin = declareAdmin({ application: acme, operatorsOnly: true, sections: [section()] });
    assert.deepEqual(admin.problems, [
      "admin section 'things' is not operators-only, but the admin area is declared operators-only: every section of it must be",
    ]);
    const { boot: b } = await boot(nothing, { application: "acme" });
    assert.equal(admin.build(b).ok, false);
  });

  it("lists the permissions and what only an operator may hold, wildcards included", () => {
    const ops = section({
      id: "ops",
      path: "/admin/ops",
      permission: "acme:admin:ops:view",
      operatorsOnly: true,
      operations: [op("runOps", "/api/admin/ops", "acme:admin:ops:manage", true)],
    });
    const admin = declareAdmin({ application: acme, sections: [section(), ops] });
    assert.deepEqual(admin.permissions(), [
      "acme:admin:console:view",
      "acme:admin:ops:manage",
      "acme:admin:ops:view",
      "acme:admin:things:view",
    ]);
    assert.deepEqual(admin.operatorsOnlyPermissions(), ["acme:admin:ops:manage", "acme:admin:ops:view"]);
    assert.deepEqual(admin.operatorsOnlyConflicts(["acme:admin:*:view"]), ["acme:admin:ops:view"]);
    assert.deepEqual(admin.operatorsOnlyConflicts(["acme:admin:things:view"]), []);
  });

  it("about reports the application, its environment and its checks without their reasons", async () => {
    const { boot: b } = await boot(nothing, { application: "acme" });
    const admin = declareAdmin({ application: acme, framework: "9.9.9" });
    const a = await (await serve(admin, b, [])).send({ permissions: ["acme:admin:console:view"] }, "GET", "/api/admin/about");
    assert.equal(a.status, 200, a.text);
    assert.equal(a.json["application"], "acme");
    assert.equal(a.json["framework"], "9.9.9");
    assert.equal(a.json["environment"], "test");
    assert.ok(Array.isArray(a.json["checks"]));
  });
});
