import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FakeClock, readConformanceText } from "@seroni/testing";
import {
  App,
  ApplicationCode,
  ClientId,
  CorrelationId,
  createContext,
  formatStartupError,
  instantFromMillis,
  jsonLogger,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  PrincipalId,
  Secret,
  Setting,
  startupError,
  textLogger,
  type AppDeclareOptions,
  type Boot,
  type Clock,
  type Declaring,
} from "../src/index.ts";

const MS = 1_000_000n;

/**
 * A `FakeClock` at `iso`. `@seroni/testing` is compiled against this package's `dist`, so the checker takes its `Instant`
 * for another brand than the one of `../src`; the instant is made again here from the same millisecond.
 */
function clockAt(iso: string): Clock {
  const fake = FakeClock.atIso(iso);
  return {
    now: () => instantFromMillis(Number(fake.now())),
    monotonicMs: () => fake.monotonicMs(),
    monotonicNanos: () => fake.monotonicNanos(),
  };
}

function declare(env: Record<string, string> = {}, opts: Partial<AppDeclareOptions> = {}): Declaring {
  return App.declare({
    name: "demo",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({ APP_ENV: "test", ...env }),
    clock: clockAt("2026-12-17T08:00:00Z"),
    ...opts,
  });
}

async function run(app: Declaring, name: string, ...args: string[]): Promise<string> {
  let out = "";
  const code = await app.declarationCommand(name)!(args, { write: (t) => void (out += t) });
  assert.equal(code, 0);
  return out;
}

/** The lines the app's own logger writes to the standard error stream while `fn` runs. */
async function logged(app: Declaring, fn: (boot: Boot) => void): Promise<string[]> {
  const cfg = await app.configure();
  if (!cfg.ok) return assert.fail(formatStartupError(cfg.error));
  const real = process.stderr.write.bind(process.stderr);
  let text = "";
  process.stderr.write = ((t: string | Uint8Array) => ((text += String(t)), true)) as typeof process.stderr.write;
  try {
    fn(cfg.value.boot);
  } finally {
    process.stderr.write = real;
  }
  return text.split("\n").filter((l) => l !== "");
}

const sayAll = (boot: Boot): void => {
  boot.logger.debug("d");
  boot.logger.info("i");
  boot.logger.warn("w");
  boot.logger.error("e");
};

describe("the core settings", () => {
  it("have the contract's defaults", async () => {
    const cfg = await declare().configure();
    assert.ok(cfg.ok);
    assert.equal(cfg.value.drainMs, 10_000);
    assert.equal(cfg.value.config.getRaw("app.shutdown.drain"), 10_000n * MS);
    assert.equal(cfg.value.config.getRaw("app.health.timeout"), 2_000n * MS);
    assert.equal(cfg.value.config.getRaw("app.log.level"), "info");
    assert.equal(cfg.value.config.getRaw("app.log.format"), "json");
  });

  it("accept the driver in any case and bound the series of a metric", async () => {
    assert.ok((await declare({ APP_METRICS_DRIVER: "noop" }).configure()).ok);
    const bad = await declare({ APP_METRICS_MAX_SERIES: "0", APP_METRICS_DRIVER: "statsd" }).configure();
    assert.ok(!bad.ok);
    const text = formatStartupError(bad.error);
    assert.match(text, /app\.metrics\.max-series' .*must be 1 to 100000, was 0/);
    assert.match(text, /app\.metrics\.driver' .*expected one of MEMORY, NOOP, found 'statsd'/);
  });

  it("refuse a health check named critical and informational", async () => {
    const r = await declare({ APP_HEALTH_CRITICAL: "db,mail", APP_HEALTH_INFORMATIONAL: "mail" }).configure();
    assert.ok(!r.ok);
    assert.equal(
      formatStartupError(r.error),
      "module 'core': key 'app.health.informational': names check 'mail', which app.health.critical names too",
    );
  });
});

describe("app.log.level and app.log.format", () => {
  it("decide the lowest level the app's logger writes, one JSON object per line", async () => {
    const at = async (level?: string): Promise<unknown[]> =>
      (await logged(declare(level === undefined ? {} : { APP_LOG_LEVEL: level }), sayAll)).map(
        (l) => (JSON.parse(l) as { level: string }).level,
      );
    assert.deepEqual(await at(), ["INFO", "WARN", "ERROR"]);
    assert.deepEqual(await at("debug"), ["DEBUG", "INFO", "WARN", "ERROR"]);
    assert.deepEqual(await at("error"), ["ERROR"]);
  });

  it("reach what the app gives its logger to: the metrics registry and the background loops", async () => {
    const lines = await logged(declare({ APP_LOG_LEVEL: "error", APP_METRICS_MAX_SERIES: "1" }), (boot) => {
      const c = boot.metrics.counter("x_total", "X.", "k");
      c.labels("a").inc();
      c.labels("b").inc(); // over the limit, which is a WARN
    });
    assert.deepEqual(lines, []);
    const warned = await logged(declare({ APP_METRICS_MAX_SERIES: "1" }), (boot) => {
      const c = boot.metrics.counter("x_total", "X.", "k");
      c.labels("a").inc();
      c.labels("b").inc();
    });
    assert.equal(warned.length, 1);
  });

  it("write text for a terminal, which is refused outside local and test", async () => {
    const [line] = await logged(declare({ APP_LOG_FORMAT: "text" }), (boot) =>
      boot.logger.info("a b", { n: 1, key: Secret.of("hidden"), empty: "" }),
    );
    assert.equal(line, 'time=2026-12-17T08:00:00Z level=INFO msg="a b" n=1 key=[REDACTED] empty=""');

    const refused = await declare({ APP_LOG_FORMAT: "text", APP_ENV: "prod" }).configure();
    assert.ok(!refused.ok);
    assert.equal(
      formatStartupError(refused.error),
      "module 'core': key 'app.log.format': text is allowed only when APP_ENV is local or test, and it is prod",
    );
    const bad = await declare({ APP_LOG_LEVEL: "loud" }).configure();
    assert.ok(!bad.ok);
    assert.match(formatStartupError(bad.error), /expected one of debug, info, warn, error, found 'loud'/);
  });

  it("do not apply to a logger given in code", async () => {
    const own = memoryLogger();
    const cfg = await declare({ APP_ENV: "prod", APP_LOG_FORMAT: "text", APP_LOG_LEVEL: "error" }, { logger: own }).configure();
    assert.ok(cfg.ok);
    sayAll(cfg.value.boot);
    assert.equal(own.records.length, 4);
  });

  it("write Go's field names for a Context", () => {
    const lines: string[] = [];
    const ctx = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("c-1"),
      principal: { id: PrincipalId.of("fwu_1"), kind: "user", permissions: [] },
      actor: { id: "usr_2", type: "principal", name: "Never Logged" },
      application: ApplicationCode.of("orders"),
    });
    const opts = { clock: clockAt("2026-12-17T08:00:00Z"), write: (l: string) => void lines.push(l) };
    jsonLogger(opts).info("hi", { x: 1 }, ctx);
    textLogger(opts).info("hi", {}, ctx);
    assert.equal(
      lines[0],
      '{"time":"2026-12-17T08:00:00Z","level":"INFO","msg":"hi","client":"acme","correlation_id":"c-1","principal":"fwu_1","principal_kind":"USER","actor":"usr_2","actor_type":"principal","application":"orders","x":1}',
    );
    assert.ok(!lines.join("").includes("Never Logged"));
  });
});

describe("the list and config-schema commands", () => {
  const demo = (): Declaring => {
    const app = declare();
    app.module({
      id: "svc",
      declare(d) {
        d.setting(Setting.string("svc.name").required());
        d.setting(Setting.secret("svc.token", "A token.").default(Secret.of("never-shown")));
        d.setting(Setting.duration("svc.wait", "How long.").default(5_401_500n * MS));
        d.setting(Setting.duration("svc.short", "A short wait.").default(1_500_000n));
        d.setting(Setting.stringList("svc.tags", "Tags.").default(["a", "b"]));
        d.setting(Setting.long("svc.size", "Size.").default(5_242_880));
        d.setting(Setting.boolean("svc.on", "On <now> & then.").default(true));
        d.setting(Setting.string("svc.empty", "Empty.").default(""));
        d.setting(Setting.url("svc.url", "Where.").optional());
      },
    });
    return app;
  };
  const vector = (name: string): string => readConformanceText(`commands/${name}`);

  it("print what Go prints", async () => {
    const app = demo();
    assert.equal(await run(app, "list"), vector("list.txt"));
    assert.equal(await run(app, "list", "--json"), vector("list.json"));
    // tracing is a module of its own here, so the bare core does not have its settings
    const withoutTracing = vector("config-schema.txt").replace(/^tracing\..*\n/gm, "");
    assert.equal(await run(app, "config-schema"), withoutTracing);
    const json = JSON.parse(vector("config-schema.json")) as { settings: { key: string }[] };
    json.settings = json.settings.filter((s) => !s.key.startsWith("tracing."));
    assert.equal(await run(app, "config-schema", "--json"), `${JSON.stringify(json)}\n`);
    // the .env.example of env-files contract section 9: one block per setting, the tracing ones left out
    const withoutTracingBlocks = vector("config-schema-env.txt")
      .split("\n\n")
      .filter((block) => !/^# TRACING_/m.test(block))
      .join("\n\n")
      .replace(/\n*$/, "\n");
    assert.equal(await run(app, "config-schema", "--env"), withoutTracingBlocks);
  });

  it("are the core's, so a module cannot claim them", () => {
    const app = declare();
    app.module({ id: "mine", declare: (d) => d.declarationCommand("list", async () => 0) });
    assert.deepEqual(app.problems, [
      { module: "mine", key: "command list", message: "claimed twice (first by module 'core')" },
    ]);
  });
});

describe("Setting.url", () => {
  it("takes what Go takes as a URI and nothing else", async () => {
    const read = async (text: string): Promise<unknown> => {
      const app = declare({ SVC_URL: text });
      app.module({ id: "svc", declare: (d) => d.setting(Setting.url("svc.url", "Where.").optional()) });
      const cfg = await app.configure();
      return cfg.ok ? cfg.value.config.getRaw("svc.url") : formatStartupError(cfg.error);
    };
    assert.equal(await read(" https://collector.example.com:4318/v1 "), "https://collector.example.com:4318/v1");
    for (const bad of ["http://a b", "http://a/%zz", "http://a/{x}"]) {
      assert.match(String(await read(bad)), /expected a URI, found/);
    }
  });
});

describe("formatStartupError", () => {
  it("names the module and key of a problem whose message does not", () => {
    assert.equal(
      formatStartupError(
        startupError([{ module: "http", key: "http.port", message: "is wrong" }, { key: "a.b", message: "a.b: is wrong" }, "plain"]),
      ),
      "module 'http': key 'http.port': is wrong\na.b: is wrong\nplain",
    );
  });
});
