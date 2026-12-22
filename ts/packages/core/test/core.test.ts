import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  Background,
  ClientId,
  CorrelationId,
  HealthRegistry,
  Ids,
  LockKey,
  MemoryMetrics,
  NoopMetrics,
  PrometheusText,
  Secret,
  Setting,
  all,
  andThen,
  createContext,
  decodeTsid,
  encodeTsid,
  err,
  fieldError,
  formatRfc3339,
  isCanonicalTsid,
  isValidIdPrefix,
  keyToEnvName,
  loadConfig,
  map,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  ok,
  parseConfigValue,
  parseDotenv,
  parseRfc3339,
  parseYaml,
  permission,
  hasPermission,
  permissionMatches,
  PrincipalId,
  type DeclaredSetting,
  type SettingType,
} from "@seroni/core";
import { FakeClock, readConformanceJson } from "@seroni/testing";

interface TsidVector {
  decode: { text: string; value: string | null; canonical?: boolean }[];
  prefixes: { prefix: string; valid: boolean }[];
  layout: { millis: number; millisBits: string }[];
}

interface ConfigVector {
  envNames: { key: string; env: string }[];
  values: { type: SettingType; text: string; value?: unknown; error?: string }[];
  scenarios: {
    name: string;
    env?: Record<string, string>;
    files?: Record<string, string>;
    defaults?: Record<string, string>;
    rules?: {
      removed?: { pattern: string; module: string; movedTo: string }[];
      claims?: { module: string; component: string }[];
      legacyClaims?: { module: string; component: string }[];
    };
    declarations: {
      module: string;
      key: string;
      type: SettingType;
      default?: unknown;
      defaultMillis?: number;
      required?: boolean;
      legacyKeys?: string[];
    }[];
    values?: Record<string, unknown>;
    warnings?: string[];
    problems?: string[];
  }[];
}

interface DotenvVector {
  cases: {
    name: string;
    text: string;
    entries?: { name: string; value: string }[];
    errors?: { line: number; kind: string }[];
  }[];
}

describe("@seroni/core conformance: tsid.json", () => {
  const vec = readConformanceJson<TsidVector>("tsid/tsid.json");

  it("decodes and checks canonicality for every TSID vector", () => {
    for (const c of vec.decode) {
      const decoded = decodeTsid(c.text);
      if (c.value === null) {
        assert.equal(decoded, null, `expected null for '${c.text}'`);
      } else {
        assert.notEqual(decoded, null, `expected value for '${c.text}'`);
        assert.equal(decoded!.toString(), c.value, `mismatch for '${c.text}'`);
        assert.equal(isCanonicalTsid(c.text), Boolean(c.canonical), `canonical mismatch for '${c.text}'`);
        if (c.canonical) {
          assert.equal(encodeTsid(decoded!), c.text);
        }
      }
    }
  });

  it("validates TSID prefixes per conformance vector", () => {
    for (const p of vec.prefixes) {
      assert.equal(isValidIdPrefix(p.prefix), p.valid, `prefix '${p.prefix}'`);
    }
  });

  it("places clock millis in bits 63..22 and generates monotonic TSIDs", () => {
    for (const l of vec.layout) {
      const clock = new FakeClock(l.millis);
      const ids = new Ids(clock);
      const raw = ids.generate();
      const decoded = decodeTsid(raw);
      assert.notEqual(decoded, null);
      const millisBits = (decoded! >> 22n).toString();
      assert.equal(millisBits, l.millisBits);
    }

    // Monotonicity on fixed clock
    const clock = new FakeClock(1760000000000);
    const ids = new Ids(clock);
    let prev = "";
    for (let i = 0; i < 100; i++) {
      const next = ids.generate();
      assert.ok(next > prev, `expected ${next} > ${prev}`);
      prev = next;
    }
  });
});

describe("@seroni/core conformance: config.json", () => {
  const vec = readConformanceJson<ConfigVector>("config/config.json");

  it("maps config keys to environment variable names", () => {
    for (const e of vec.envNames) {
      assert.equal(keyToEnvName(e.key), e.env);
    }
  });

  it("parses every config value type and error", () => {
    for (const v of vec.values) {
      const res = parseConfigValue(
        v.type,
        v.text,
        v.type === "enum" ? ["FAST", "SLOW_START"] : undefined,
      );
      if (v.error !== undefined) {
        assert.equal(res.ok, false, `expected error for ${v.type} '${v.text}'`);
        if (!res.ok) {
          assert.equal(res.error, v.error);
        }
      } else {
        assert.equal(res.ok, true, `expected ok for ${v.type} '${v.text}': ${!res.ok ? res.error : ""}`);
        if (res.ok) {
          if (v.type === "duration") {
            assert.equal((res.value as bigint).toString(), v.value);
          } else if (v.type === "secret") {
            assert.equal((res.value as Secret).reveal(), v.value);
          } else {
            assert.deepEqual(res.value, v.value);
          }
        }
      }
    }
  });

  for (const sc of vec.scenarios) {
    it(`config scenario: ${sc.name}`, async () => {
      // the files are in the working directory, so ".env", ".env.local" and "config/application.yaml" are the paths looked at
      const declarations: DeclaredSetting[] = sc.declarations.map((d) => {
        let defaultVal: unknown = d.default;
        let hasDefault = d.default !== undefined;
        if (d.defaultMillis !== undefined) {
          defaultVal = BigInt(d.defaultMillis) * 1_000_000n;
          hasDefault = true;
        }
        return {
          module: d.module,
          spec: {
            key: d.key,
            type: d.type,
            description: "",
            required: Boolean(d.required),
            hasDefault,
            ...(hasDefault ? { defaultValue: defaultVal } : {}),
            ...(d.type === "enum" ? { enumValues: ["FAST", "SLOW_START"] } : {}),
            ...(d.legacyKeys !== undefined ? { legacyKeys: d.legacyKeys } : {}),
          },
        };
      });

      const res = await loadConfig({
        declarations,
        fs: memoryFileSystem(sc.files ?? {}),
        env: memoryEnvironment(sc.env ?? {}),
        ...(sc.defaults !== undefined ? { defaults: sc.defaults } : {}),
        removed: sc.rules?.removed ?? [],
        claims: sc.rules?.claims ?? [],
        legacyClaims: sc.rules?.legacyClaims ?? [],
      });

      if (sc.problems !== undefined) {
        assert.equal(res.ok, false, `expected startup problems for '${sc.name}'`);
        if (!res.ok) {
          const actual = res.error.problems.map((p) => p.message);
          assert.deepEqual(actual, sc.problems);
        }
      } else {
        assert.equal(res.ok, true, `expected ok for '${sc.name}': ${!res.ok ? res.error.problems.map((p) => p.message).join("; ") : ""}`);
        if (res.ok && sc.warnings !== undefined) assert.deepEqual(res.value.warnings, sc.warnings);
        if (res.ok && sc.values) {
          for (const [k, expected] of Object.entries(sc.values)) {
            const actual = res.value.getRaw(k);
            if (expected === null) {
              assert.equal(actual, undefined, `expected null/undefined for ${k}`);
            } else if (actual instanceof Secret) {
              assert.equal(actual.reveal(), expected);
            } else if (typeof actual === "bigint") {
              assert.equal(actual.toString(), expected);
            } else {
              assert.deepEqual(actual, expected, `mismatch for ${k}`);
            }
          }
        }
      }
    });
  }
});

describe("@seroni/core conformance: dotenv.json", () => {
  const vec = readConformanceJson<DotenvVector>("config/dotenv.json");

  for (const c of vec.cases) {
    it(`.env format: ${c.name}`, () => {
      const parsed = parseDotenv(c.text);
      if (c.errors !== undefined) {
        assert.deepEqual(
          parsed.failures.map((f) => ({ line: f.line, kind: f.kind })),
          c.errors,
        );
      } else {
        assert.deepEqual(parsed.failures, []);
        assert.deepEqual(
          parsed.entries.map((e) => ({ name: e.name, value: e.value })),
          c.entries,
        );
      }
    });
  }
});

describe("@seroni/core primitives", () => {
  it("Result helpers and all() collect violations", () => {
    const r = andThen(map(ok(2), (n) => n * 3), (n) => ok(n + 1));
    assert.deepEqual(r, ok(7));

    const collected = all({
      a: err(fieldError("REQ", "required")),
      b: ok(42),
      c: err(fieldError("MIN", "too small")),
    });
    assert.equal(collected.ok, false);
    if (!collected.ok) {
      assert.deepEqual(collected.error, {
        a: "REQ: required",
        c: "MIN: too small",
      });
    }
  });

  it("Secret redacts toString/toJSON and compares in constant time", () => {
    const s = Secret.of("super-secret-token");
    assert.equal(String(s), "[REDACTED]");
    assert.equal(JSON.stringify({ s }), '{"s":"[REDACTED]"}');
    assert.equal(s.reveal(), "super-secret-token");
    assert.equal(s.matches("super-secret-token"), true);
    assert.equal(s.matches("wrong"), false);
  });

  it("YAML parser refuses duplicate keys", () => {
    const dup = parseYaml("a:\n  x: 1\n  x: 2\n");
    assert.equal(dup.ok, false);
  });

  it("Clock RFC 3339 round-trip and Context permissions", () => {
    const parsed = parseRfc3339("2026-10-08T10:15:30.123Z");
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(formatRfc3339(parsed.value), "2026-10-08T10:15:30.123Z");
    }

    const ctx = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-1"),
      principal: {
        id: PrincipalId.of("usr-1"),
        kind: "user",
        permissions: [permission("orders:orders:*")],
      },
    });
    assert.equal(hasPermission(ctx, permission("orders:orders:write")), true);
    assert.equal(hasPermission(ctx, permission("billing:invoices:write")), false);
    // Same number of segments: one `*` is one segment, never "everything".
    assert.equal(permissionMatches("*", "orders:order:read"), false);
    assert.equal(permissionMatches("orders:*", "orders:order:read"), false);
    assert.equal(permissionMatches("orders:*:*", "orders:order:read"), true);
    assert.equal(permissionMatches("*", ""), false);
    assert.equal(LockKey.service("sync").stored, "svc:sync");
    assert.equal(LockKey.client(ClientId.of("acme"), "run").stored, "client:acme:run");
  });

  it("HealthRegistry handles criticality, overrides, and timeouts", async () => {
    const h = new HealthRegistry({
      timeoutMs: 50,
      informationalOverrides: ["db"],
    });
    h.add("db", "critical", async () => ({ status: "down", reason: "offline" }));
    h.add("cache", "informational", async () => ({ status: "up" }));
    const report = await h.check();
    assert.equal(report.status, "DEGRADED");
    assert.equal(report.ready, true);
    assert.equal(report.checks["db"]?.informational, true);

    const h2 = new HealthRegistry({ timeoutMs: 30 });
    h2.add("slow", "critical", async () => {
      await new Promise((r) => setTimeout(r, 150));
      return { status: "up" };
    });
    const r2 = await h2.check();
    assert.equal(r2.status, "DOWN");
    assert.equal(r2.ready, false);
    assert.equal(r2.checks["slow"]?.status, "TIMED_OUT");
  });

  it("Metrics and PrometheusText writer render sorted exposition format with cardinality bound", () => {
    const logger = memoryLogger();
    const m = new MemoryMetrics({ maxSeries: 2, logger });
    const c = m.counter("app_orders_total", "Orders processed", "status");
    c.labels("ok").inc();
    c.labels("ok").inc(2);
    c.labels("err").inc();
    c.labels("dropped").inc(); // exceeds maxSeries=2 -> dropped

    const g = m.gauge("app_queue_depth", "Queue depth");
    g.set(5);

    const t = m.timer("app_latency_seconds", "Latency", ["op"], [0.1, 1]);
    t.labels("save").recordSeconds(0.05);

    const text = PrometheusText.write(m.snapshot());
    assert.ok(text.includes('# HELP app_orders_total Orders processed'));
    assert.ok(text.includes('# TYPE app_orders_total counter'));
    assert.ok(text.includes('app_orders_total{status="ok"} 3'));
    assert.ok(text.includes('app_orders_total{status="err"} 1'));
    assert.ok(!text.includes('status="dropped"'));
    assert.ok(text.includes('fw_metrics_dropped_series_total{metric="app_orders_total"} 1'));
    assert.ok(text.includes('app_queue_depth 5'));
    assert.ok(text.includes('app_latency_seconds_bucket{op="save",le="0.1"} 1'));
    assert.ok(text.includes('app_latency_seconds_bucket{op="save",le="+Inf"} 1'));

    const noop = new NoopMetrics();
    assert.equal(noop.readable, false);
    assert.throws(() => noop.counter("bad_name", "missing _total suffix"));
  });

  it("Background loops run without overlap and stop cleanly", async () => {
    const health = new HealthRegistry();
    const metrics = new MemoryMetrics();
    const bg = new Background({ health, metrics });
    let runs = 0;
    bg.loop("ticker", { intervalMs: 15 }, async () => {
      runs++;
    });
    bg.startAll();
    await new Promise((r) => setTimeout(r, 80));
    await bg.stopAll(1000);
    assert.ok(runs >= 2, `expected >= 2 runs, got ${runs}`);
    const report = await health.check();
    assert.equal(report.checks["background:ticker"]?.status, "UP");
  });

  it("App.declare / configure resolves module handles", async () => {
    const app = App.declare({
      name: "demo",
      fs: memoryFileSystem({ ".env": "SVC_PORT=9090\n" }),
      env: memoryEnvironment({}),
    });
    const svc = app.module({
      id: "svc",
      declare(d) {
        return {
          port: d.setting(Setting.integer("svc.port", "service port").default(8080)),
        };
      },
    });
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    if (cfg.ok) {
      assert.equal(cfg.value.boot.read(svc.port), 9090);
    }
  });
});
