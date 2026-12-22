import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  eventTypeCode,
  ok,
  useCaseName,
  type Context,
  type Result,
} from "@seroni/core";
import { readSchemaHistory, runMigrations, type DbError } from "@seroni/db";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  deterministicIds,
  readConformanceJson,
  readConformanceText,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  auditNone,
  command,
  failOnConflict,
  notFoundError,
  remove,
  retryOnConflict,
  validationUseCaseError,
  type DomainEvent,
  type UseCase,
  type UseCaseError,
} from "@seroni/usecase";
import {
  CLIENT_SETTINGS_MIGRATION_SET,
  ClientSettings,
  ClientSettingsRepository,
  ClientSettingsStore,
  SettingCodecs,
  createClientSettingsStore,
  isDecodeError,
  isRuleRefusedError,
  mustDefineSetting,
  splitJsonArray,
  splitJsonObject,
  type ClientSetting,
  type ClientSettingsError,
  type CurrentClientSettings,
} from "../src/index.ts";

// ---------------------------------------------------------------------------
// Catalog settings matching conformance/settings/client-settings.json
// ---------------------------------------------------------------------------

const ModeCodec = SettingCodecs.enumValues(["MANUAL", "AUTO"] as const, "Mode");
type Mode = "MANUAL" | "AUTO";

const SlaCodec = SettingCodecs.object(
  {
    low: SettingCodecs.withDefault(SettingCodecs.int32(), 0),
    normal: SettingCodecs.withDefault(SettingCodecs.int32(), 0),
    high: SettingCodecs.withDefault(SettingCodecs.int32(), 0),
    urgent: SettingCodecs.withDefault(SettingCodecs.int32(), 0),
  },
  { name: "Sla" },
);

interface Sla {
  readonly low: number;
  readonly normal: number;
  readonly high: number;
  readonly urgent: number;
}

function slaRule(v: Sla): string | undefined {
  for (const m of [v.low, v.normal, v.high, v.urgent]) {
    if (m < 1 || m > 43200) {
      return "Each time is 1 to 43200 minutes.";
    }
  }
  if (v.urgent > v.high || v.high > v.normal || v.normal > v.low) {
    return "A more urgent ticket cannot be given more time.";
  }
  return undefined;
}

const SETTING_BIG = mustDefineSetting("counter.big", SettingCodecs.int64(), 0n);
const SETTING_FLAG = mustDefineSetting("ui.beta", SettingCodecs.boolean(), false);
const SETTING_LIMIT = mustDefineSetting("api.limit", SettingCodecs.int32(), 100);
const SETTING_MODE = mustDefineSetting<Mode>("billing.mode", ModeCodec, "MANUAL");
const SETTING_PREFIX = mustDefineSetting("invoice.prefix", SettingCodecs.string(), "INV-");
const SETTING_RATIO = mustDefineSetting("tax.ratio", SettingCodecs.number(), 0.2);
const SETTING_SLA = mustDefineSetting<Sla>(
  "tickets.sla",
  SlaCodec,
  { low: 2880, normal: 1440, high: 480, urgent: 60 },
  slaRule,
);
const SETTING_TAGS = mustDefineSetting(
  "ticket.tags",
  SettingCodecs.array(SettingCodecs.string()),
  [] as readonly string[],
);

interface SettingAdapter {
  readonly key: string;
  get(store: ClientSettingsStore, client: ClientId): Promise<Result<string, ClientSettingsError>>;
  with(settings: ClientSettings, rawValueJson: string): Result<ClientSettings, ClientSettingsError>;
  without(settings: ClientSettings): ClientSettings;
  check(rawValueJson: string): Result<string | undefined, string>;
}

function adaptSetting<T>(setting: ClientSetting<T>): SettingAdapter {
  return {
    key: setting.key,
    async get(store, client) {
      const res = await store.get(client, setting);
      if (!res.ok) return res;
      const enc = setting.codec.encode(res.value);
      assert.ok(enc.ok, `failed to re-encode decoded value for ${setting.key}`);
      return ok(enc.value);
    },
    with(settings, rawValueJson) {
      const decoded = setting.codec.decode(rawValueJson);
      assert.ok(decoded.ok, `conformance vector value failed decode for ${setting.key}: ${decoded.ok ? "" : decoded.error}`);
      return settings.with(setting, decoded.value);
    },
    without(settings) {
      return settings.without(setting);
    },
    check(rawValueJson) {
      const decoded = setting.codec.decode(rawValueJson);
      if (!decoded.ok) return err(decoded.error);
      return ok(setting.check(decoded.value));
    },
  };
}

const CATALOG: Readonly<Record<string, SettingAdapter>> = {
  big: adaptSetting(SETTING_BIG),
  flag: adaptSetting(SETTING_FLAG),
  limit: adaptSetting(SETTING_LIMIT),
  mode: adaptSetting(SETTING_MODE),
  prefix: adaptSetting(SETTING_PREFIX),
  ratio: adaptSetting(SETTING_RATIO),
  sla: adaptSetting(SETTING_SLA),
  tags: adaptSetting(SETTING_TAGS),
};

// ---------------------------------------------------------------------------
// Application Save UseCase wired to UseCaseRunner
// ---------------------------------------------------------------------------

interface SaveSettingsCmd {
  readonly current: CurrentClientSettings;
  readonly changed: ClientSettings;
}

const SETTINGS_CHANGED_EVENT = eventTypeCode("settings:client:settings:changed");

function makeSaveUseCase(
  repo: ClientSettingsRepository,
  events: Events,
): UseCase<SaveSettingsCmd, DomainEvent> {
  return {
    name: useCaseName("save-client-settings"),
    authorize: () => ok(Grant.public()),
    async execute(ctx, auth) {
      const cmd = command(auth);
      const ev = events.of(ctx, SETTINGS_CHANGED_EVENT, cmd.changed.id, { id: cmd.changed.id });
      return ok(repo.savePlan(ctx, cmd.current, cmd.changed, ev));
    },
    auditData: auditNone(),
  };
}

function ctxFor(client: string): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-settings-test"),
    principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
  });
}

// ---------------------------------------------------------------------------
// Lossless raw-JSON extractor for conformance/settings/client-settings.json
// (preserves exact int64 literals like 9007199254740993 without float rounding)
// ---------------------------------------------------------------------------

interface RawOp {
  readonly op: string;
  readonly as?: string | undefined;
  readonly id?: string | undefined;
  readonly client?: string | undefined;
  readonly setting?: string | undefined;
  readonly version?: number | undefined;
  readonly valueRaw?: string | undefined;
  readonly settingsRaw?: string | undefined;
  readonly note?: string | undefined;
}

interface RawExpect {
  readonly ok: boolean;
  readonly valueRaw?: string | undefined;
  readonly result?: string | undefined;
  readonly code?: string | undefined;
  readonly kind?: string | undefined;
  readonly found?: boolean | undefined;
  readonly version?: number | undefined;
  readonly id?: string | undefined;
  readonly valuesRaw?: string | undefined;
  readonly problem?: string | null | undefined;
  readonly error?: {
    readonly exception: string;
    readonly messageJava?: string;
    readonly namesKey?: boolean;
    readonly namesClient?: boolean;
  } | undefined;
}

interface RawRow {
  readonly client_id: string;
  readonly version: number;
  readonly settingsRaw: string;
  readonly storedText: string;
}

interface RawScript {
  readonly name: string;
  readonly ops: readonly RawOp[];
  readonly expect: readonly RawExpect[];
  readonly rows: readonly RawRow[];
}

function parseRawConformanceScripts(text: string): readonly RawScript[] {
  const root = splitJsonObject(text);
  assert.ok(root.ok, "root conformance json must be an object");
  const scriptsArr = splitJsonArray(root.value.get("scripts")!);
  assert.ok(scriptsArr.ok, "scripts must be an array");

  return scriptsArr.value.map((scriptJson) => {
    const sc = splitJsonObject(scriptJson);
    assert.ok(sc.ok);
    const name = JSON.parse(sc.value.get("name")!) as string;

    const opsArr = splitJsonArray(sc.value.get("ops")!);
    assert.ok(opsArr.ok);
    const ops: RawOp[] = opsArr.value.map((opJson) => {
      const m = splitJsonObject(opJson);
      assert.ok(m.ok);
      const getStr = (k: string): string | undefined => {
        const r = m.value.get(k);
        return r !== undefined ? (JSON.parse(r) as string) : undefined;
      };
      const getNum = (k: string): number | undefined => {
        const r = m.value.get(k);
        return r !== undefined ? (JSON.parse(r) as number) : undefined;
      };
      return {
        op: getStr("op")!,
        ...(getStr("as") !== undefined ? { as: getStr("as") } : {}),
        ...(getStr("id") !== undefined ? { id: getStr("id") } : {}),
        ...(getStr("client") !== undefined ? { client: getStr("client") } : {}),
        ...(getStr("setting") !== undefined ? { setting: getStr("setting") } : {}),
        ...(getNum("version") !== undefined ? { version: getNum("version") } : {}),
        ...(m.value.get("value") !== undefined ? { valueRaw: m.value.get("value") } : {}),
        ...(m.value.get("settings") !== undefined ? { settingsRaw: m.value.get("settings") } : {}),
        ...(getStr("note") !== undefined ? { note: getStr("note") } : {}),
      };
    });

    const expArr = splitJsonArray(sc.value.get("expect")!);
    assert.ok(expArr.ok);
    const expect: RawExpect[] = expArr.value.map((expJson) => {
      const m = splitJsonObject(expJson);
      assert.ok(m.ok);
      const getParsed = <T>(k: string): T | undefined => {
        const r = m.value.get(k);
        return r !== undefined ? (JSON.parse(r) as T) : undefined;
      };
      return {
        ok: getParsed<boolean>("ok")!,
        ...(m.value.get("value") !== undefined ? { valueRaw: m.value.get("value") } : {}),
        ...(getParsed<string>("result") !== undefined ? { result: getParsed<string>("result") } : {}),
        ...(getParsed<string>("code") !== undefined ? { code: getParsed<string>("code") } : {}),
        ...(getParsed<string>("kind") !== undefined ? { kind: getParsed<string>("kind") } : {}),
        ...(getParsed<boolean>("found") !== undefined ? { found: getParsed<boolean>("found") } : {}),
        ...(getParsed<number>("version") !== undefined ? { version: getParsed<number>("version") } : {}),
        ...(getParsed<string>("id") !== undefined ? { id: getParsed<string>("id") } : {}),
        ...(m.value.get("values") !== undefined ? { valuesRaw: m.value.get("values") } : {}),
        ...(m.value.has("problem") ? { problem: getParsed<string | null>("problem") ?? null } : {}),
        ...(getParsed<RawExpect["error"]>("error") !== undefined
          ? { error: getParsed<RawExpect["error"]>("error") }
          : {}),
      };
    });

    const rowsArr = splitJsonArray(sc.value.get("rows")!);
    assert.ok(rowsArr.ok);
    const rows: RawRow[] = rowsArr.value.map((rowJson) => {
      const m = splitJsonObject(rowJson);
      assert.ok(m.ok);
      return {
        client_id: JSON.parse(m.value.get("client_id")!) as string,
        version: JSON.parse(m.value.get("version")!) as number,
        settingsRaw: m.value.get("settings")!,
        storedText: JSON.parse(m.value.get("storedText")!) as string,
      };
    });

    return { name, ops, expect, rows };
  });
}

async function assertJsonbEqual(
  iso: IsolatedDatabase,
  actualJson: string,
  expectedJson: string,
  label: string,
): Promise<void> {
  const res = await iso.db.query("SELECT ($1::text::jsonb = $2::text::jsonb) AS eq", [actualJson, expectedJson]);
  assert.ok(res.ok, `${label}: jsonb comparison query failed: ${res.ok ? "" : res.error.message}`);
  assert.equal(
    res.value.rows[0]?.["eq"],
    true,
    `${label}: expected jsonb ${expectedJson}, got ${actualJson}`,
  );
}

// ---------------------------------------------------------------------------
// Live PostgreSQL 18 Integration & Conformance Suite
// ---------------------------------------------------------------------------

describe("@seroni/client-settings PostgreSQL 18 conformance & integration", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  let iso: IsolatedDatabase;
  let repo: ClientSettingsRepository;
  let store: ClientSettingsStore;
  let clock: FakeClock;
  let runner: UseCaseRunner;
  let saveUc: UseCase<SaveSettingsCmd, DomainEvent>;

  before(async () => {
    pg = await acquireTestPostgres();
    iso = await createIsolatedDatabase(pg.baseUrl);
    const migRes = await runMigrations(iso.db, [OUTBOX_MIGRATION_SET, CLIENT_SETTINGS_MIGRATION_SET]);
    assert.ok(
      migRes.ok,
      migRes.ok ? "" : migRes.error.problems.map((p) => p.message).join("; "),
    );
    repo = new ClientSettingsRepository();
    store = createClientSettingsStore(iso.db, repo);
    clock = FakeClock.atIso("2026-10-18T10:00:00Z");
    const ids = deterministicIds(clock, 1);
    const events = new Events(ids, clock);
    runner = new UseCaseRunner({ db: iso.db, clock, ids });
    saveUc = makeSaveUseCase(repo, events);
  });

  after(async () => {
    if (iso) await iso.drop();
    if (pg) pg.release();
  });

  async function truncateTables(): Promise<void> {
    const res = await iso.db.execute("TRUNCATE fw_client_settings, outbox_messages");
    assert.ok(res.ok, res.ok ? "" : res.error.message);
  }

  it("matches conformance/migrations/client-settings.json in live fw_schema_history", async () => {
    const expected = readConformanceJson<{
      module: string;
      rows: { version: number; description: string; checksum: string }[];
    }>("migrations/client-settings.json");

    const hist = await readSchemaHistory(iso.db, "client-settings");
    assert.ok(hist.ok, hist.ok ? "" : hist.error.problems.map((p) => p.message).join("; "));
    assert.equal(hist.value.length, expected.rows.length);
    for (let i = 0; i < expected.rows.length; i++) {
      assert.equal(hist.value[i]!.module, expected.module);
      assert.equal(hist.value[i]!.version, expected.rows[i]!.version);
      assert.equal(hist.value[i]!.description, expected.rows[i]!.description);
      assert.equal(hist.value[i]!.checksum, expected.rows[i]!.checksum);
    }
  });

  it("passes ALL 16 conformance scripts (86 ops) from conformance/settings/client-settings.json", async () => {
    const rawText = readConformanceText("settings/client-settings.json");
    const scripts = parseRawConformanceScripts(rawText);
    assert.equal(scripts.length, 16, "expected 16 conformance scripts");

    let totalOps = 0;
    for (const sc of scripts) {
      await truncateTables();
      assert.equal(sc.ops.length, sc.expect.length, `script "${sc.name}" op/expect length mismatch`);

      const held = new Map<string, { cur: CurrentClientSettings; set: ClientSettings }>();

      for (let i = 0; i < sc.ops.length; i++) {
        totalOps++;
        const op = sc.ops[i]!;
        const exp = sc.expect[i]!;
        const where = `[${sc.name}] op ${i} (${op.op}${op.setting ? ` ${op.setting}` : ""})`;
        const adapter = op.setting !== undefined ? CATALOG[op.setting] : undefined;

        let gotSettingErr: ClientSettingsError | undefined;
        let gotUseCaseErr: UseCaseError | undefined;
        let gotValueRaw: string | undefined;

        switch (op.op) {
          case "get": {
            assert.ok(adapter, `${where}: unknown catalog setting ${op.setting}`);
            const res = await adapter.get(store, ClientId.of(op.client!));
            if (res.ok) {
              gotValueRaw = res.value;
            } else {
              gotSettingErr = res.error;
            }
            break;
          }

          case "set":
          case "unset": {
            assert.ok(adapter, `${where}: unknown catalog setting ${op.setting}`);
            const clientId = ClientId.of(op.client!);
            const curRes = await repo.forClient(iso.db, clientId);
            assert.ok(curRes.ok, `${where}: forClient failed`);
            let changed: ClientSettings;
            if (op.op === "set") {
              const w = adapter.with(curRes.value.settings, op.valueRaw!);
              if (!w.ok) {
                gotSettingErr = w.error;
                break;
              }
              changed = w.value;
            } else {
              changed = adapter.without(curRes.value.settings);
            }
            const runRes = await runner.run(saveUc, ctxFor(op.client!), {
              current: curRes.value,
              changed,
            });
            if (!runRes.ok) {
              gotUseCaseErr = runRes.error;
            }
            break;
          }

          case "rawSet": {
            const rawRes = await iso.db.execute(
              "INSERT INTO fw_client_settings (client_id, version, settings) VALUES ($1, $2, $3::text::jsonb) " +
                "ON CONFLICT (client_id) DO UPDATE SET version = EXCLUDED.version, settings = EXCLUDED.settings",
              [op.client!, op.version!, op.settingsRaw!],
            );
            assert.ok(rawRes.ok, `${where}: rawSet failed: ${rawRes.ok ? "" : rawRes.error.message}`);
            break;
          }

          case "load": {
            const clientId = ClientId.of(op.client!);
            const curRes = await repo.forClient(iso.db, clientId);
            assert.ok(curRes.ok, `${where}: forClient failed`);
            held.set(op.as!, { cur: curRes.value, set: curRes.value.settings });
            assert.equal(curRes.value.version, exp.version, `${where}: version`);
            assert.equal(curRes.value.settings.id, exp.id, `${where}: id`);
            await assertJsonbEqual(
              iso,
              curRes.value.settings.toJsonText(),
              exp.valuesRaw!,
              `${where}: loaded values`,
            );
            break;
          }

          case "with": {
            assert.ok(adapter, `${where}: unknown catalog setting`);
            const h = held.get(op.as!);
            assert.ok(h, `${where}: unknown held aggregate ${op.as}`);
            const w = adapter.with(h.set, op.valueRaw!);
            if (w.ok) {
              h.set = w.value;
            } else {
              gotSettingErr = w.error;
            }
            break;
          }

          case "without": {
            assert.ok(adapter, `${where}: unknown catalog setting`);
            const h = held.get(op.as!);
            assert.ok(h, `${where}: unknown held aggregate ${op.as}`);
            h.set = adapter.without(h.set);
            break;
          }

          case "save":
          case "saveAs": {
            const h = held.get(op.as!);
            assert.ok(h, `${where}: unknown held aggregate ${op.as}`);
            const callerClient = op.op === "saveAs" ? op.client! : h.set.id;
            const runRes = await runner.run(saveUc, ctxFor(callerClient), {
              current: h.cur,
              changed: h.set,
            });
            if (!runRes.ok) {
              gotUseCaseErr = runRes.error;
            }
            break;
          }

          case "find": {
            const findRes = await repo.find(iso.db, ClientId.of(op.client!), op.id!);
            assert.ok(findRes.ok, `${where}: find failed`);
            assert.equal(findRes.value !== undefined, exp.found, `${where}: found`);
            break;
          }

          case "check": {
            assert.ok(adapter, `${where}: unknown catalog setting`);
            const checkRes = adapter.check(op.valueRaw!);
            assert.ok(checkRes.ok, `${where}: check decode failed`);
            const expectedProblem = exp.problem === null ? undefined : exp.problem;
            assert.equal(checkRes.value, expectedProblem, `${where}: problem`);
            break;
          }

          default:
            assert.fail(`${where}: unsupported conformance op ${op.op}`);
        }

        // Verify op outcome against `expect`
        if (op.op === "load" || op.op === "find" || op.op === "check" || op.op === "rawSet" || op.op === "without") {
          continue;
        }

        // Documented Java (Jackson) leniency: Java coerces "12" -> 12, stricter readers (Go, Rust, TS) refuse it.
        if (op.note && op.note.includes("coerces the string")) {
          assert.ok(
            gotSettingErr !== undefined && isDecodeError(gotSettingErr),
            `${where}: expected stricter TS reader to refuse quoted string for integer`,
          );
          assert.ok(gotSettingErr.message.includes(adapter!.key));
          assert.ok(gotSettingErr.message.includes(op.client!));
          continue;
        }

        if (exp.result === "failed") {
          assert.ok(gotUseCaseErr !== undefined, `${where}: expected usecase failure ${exp.code}`);
          assert.equal(gotUseCaseErr.code, exp.code, `${where}: error code`);
          assert.equal(gotUseCaseErr.kind, exp.kind, `${where}: error kind`);
        } else if (exp.error !== undefined) {
          assert.ok(
            gotSettingErr !== undefined,
            `${where}: expected error (${exp.error.exception})`,
          );
          if (exp.error.namesKey) {
            assert.ok(
              gotSettingErr.message.includes(adapter!.key),
              `${where}: error "${gotSettingErr.message}" must name key ${adapter!.key}`,
            );
          }
          if (exp.error.namesClient) {
            assert.ok(
              gotSettingErr.message.includes(op.client!),
              `${where}: error "${gotSettingErr.message}" must name client ${op.client}`,
            );
          }
          if (exp.error.exception === "IllegalStateException") {
            assert.ok(
              isDecodeError(gotSettingErr),
              `${where}: expected decode error, got ${gotSettingErr.kind}`,
            );
          } else if (exp.error.exception === "IllegalArgumentException") {
            assert.ok(
              isRuleRefusedError(gotSettingErr),
              `${where}: expected rule-refused error, got ${gotSettingErr.kind}`,
            );
            if (exp.error.messageJava !== undefined) {
              assert.equal(gotSettingErr.message, exp.error.messageJava, `${where}: rule message`);
            }
          }
        } else {
          assert.equal(
            gotSettingErr,
            undefined,
            `${where}: unexpected setting error: ${gotSettingErr?.message}`,
          );
          assert.equal(
            gotUseCaseErr,
            undefined,
            `${where}: unexpected usecase error: ${gotUseCaseErr?.code} ${gotUseCaseErr?.message}`,
          );
          if (op.op === "get" && exp.valueRaw !== undefined) {
            assert.ok(gotValueRaw !== undefined, `${where}: expected a decoded value`);
            await assertJsonbEqual(iso, gotValueRaw, exp.valueRaw, `${where}: get value`);
            // Extra precision check for 64-bit integer beyond MAX_SAFE_INTEGER
            if (exp.valueRaw.trim() === "9007199254740993") {
              assert.equal(gotValueRaw, "9007199254740993", `${where}: exact int64 precision`);
            }
          }
        }
      }

      // Compare final rows in fw_client_settings
      const rowsRes = await iso.db.query(
        "SELECT client_id, version, settings::text AS settings_text FROM fw_client_settings ORDER BY client_id",
      );
      assert.ok(rowsRes.ok);
      assert.equal(
        rowsRes.value.rows.length,
        sc.rows.length,
        `[${sc.name}] row count mismatch`,
      );
      for (let rIdx = 0; rIdx < sc.rows.length; rIdx++) {
        const actual: Record<string, unknown> = rowsRes.value.rows[rIdx]!;
        const want = sc.rows[rIdx]!;
        assert.equal(actual["client_id"], want.client_id, `[${sc.name}] row ${rIdx} client_id`);
        assert.equal(Number(actual["version"]), want.version, `[${sc.name}] row ${rIdx} version`);
        await assertJsonbEqual(
          iso,
          String(actual["settings_text"]),
          want.settingsRaw,
          `[${sc.name}] row ${want.client_id} settings`,
        );
        // Verify exact int64 spelling is preserved in PostgreSQL jsonb::text
        if (want.storedText.includes("9007199254740993")) {
          assert.ok(
            String(actual["settings_text"]).includes("9007199254740993"),
            `[${sc.name}] PostgreSQL settings::text must preserve exact int64 9007199254740993`,
          );
        }
      }
    }

    assert.equal(totalOps, 86, "expected all 86 conformance operations to execute");
  });

  it("commits settings, outbox event, and audit row in one transaction and writes nothing on rollback", async () => {
    await truncateTables();
    const acme = ClientId.of("acme");
    const curRes = await repo.forClient(iso.db, acme);
    assert.ok(curRes.ok);

    const changedRes = curRes.value.settings.with(SETTING_PREFIX, "ACME-");
    assert.ok(changedRes.ok);

    const committed = await runner.run(saveUc, ctxFor("acme"), {
      current: curRes.value,
      changed: changedRes.value,
    });
    assert.ok(committed.ok);

    // Outbox must contain both the domain event and the audit row (entityType = ClientSettings)
    const outbox = await iso.db.query(
      "SELECT type, payload FROM outbox_messages ORDER BY type",
    );
    assert.ok(outbox.ok);
    assert.equal(outbox.value.rows.length, 2);
    const auditRow = outbox.value.rows.find((r) => r["type"] === "AUDIT_LOG");
    assert.ok(auditRow !== undefined);
    const auditPayload = JSON.parse(String(auditRow["payload"])) as {
      entityType: string;
      entityId: string;
      operation: string;
    };
    assert.equal(auditPayload.entityType, "ClientSettings");
    assert.equal(auditPayload.entityId, "acme");
    assert.equal(auditPayload.operation, "save-client-settings");

    // A failing/rolled-back use case writes nothing to fw_client_settings or outbox_messages
    const failingUc: UseCase<{ prefix: string }, DomainEvent> = {
      name: useCaseName("failing-settings-write"),
      validate(_ctx, cmd) {
        if (cmd.prefix.length === 0) {
          return err(validationUseCaseError("EMPTY_PREFIX", "prefix is required"));
        }
        return ok(undefined);
      },
      authorize: () => ok(Grant.public()),
      async execute(ctx, auth, db) {
        const c = await repo.forClient(db, ctx.client);
        if (!c.ok) return c;
        const w = c.value.settings.with(SETTING_PREFIX, command(auth).prefix);
        if (!w.ok) return err(validationUseCaseError("BAD", w.error.message));
        const ev = new Events(deterministicIds(clock, 50), clock).of(
          ctx,
          SETTINGS_CHANGED_EVENT,
          ctx.client,
          {},
        );
        // Deliberately save a stale version (loaded version + 99 via a second write) or fail in plan
        const { loaded: _loaded, ...current } = c.value;
        const badPlan = repo.savePlan(
          ctx,
          { ...current, found: false, version: 0 }, // triggers UNIQUE_VIOLATION on existing row
          w.value,
          ev,
        );
        return ok(badPlan);
      },
      auditData: auditNone(),
    };

    const failRes = await runner.run(failingUc, ctxFor("acme"), { prefix: "ROLLBACK-" });
    assert.ok(!failRes.ok);
    assert.equal(failRes.error.code, "UNIQUE_VIOLATION");

    // Prefix is still "ACME-" and no extra outbox rows were committed
    const readBack = await store.get(acme, SETTING_PREFIX);
    assert.deepEqual(readBack, { ok: true, value: "ACME-" });
    const outboxAfter = await iso.db.query("SELECT count(*)::int AS cnt FROM outbox_messages");
    assert.ok(outboxAfter.ok);
    assert.equal(Number(outboxAfter.value.rows[0]?.["cnt"]), 2);
  });

  it("retries STALE_AGGREGATE under retryOnConflict and supports version-checked delete", async () => {
    await truncateTables();
    const acme = ClientId.of("acme");
    const ids = deterministicIds(clock, 100);
    const events = new Events(ids, clock);

    // Seed initial row at version 1
    const initCur = await repo.forClient(iso.db, acme);
    assert.ok(initCur.ok);
    const initChanged = initCur.value.settings.with(SETTING_LIMIT, 10);
    assert.ok(initChanged.ok);
    const seeded = await runner.run(saveUc, ctxFor("acme"), {
      current: initCur.value,
      changed: initChanged.value,
    });
    assert.ok(seeded.ok);

    // Use case that reloads on every attempt; inject a concurrent write during attempt 1
    let injected = false;
    const retryUc: UseCase<{ limit: number }, DomainEvent, CurrentClientSettings> = {
      name: useCaseName("update-limit-retry"),
      authorize: () => ok(Grant.public()),
      async load(ctx, _auth, db) {
        return repo.forClient(db, ctx.client);
      },
      whenMissing: () => notFoundError("SETTINGS_NOT_FOUND", "No such settings."),
      async execute(ctx, auth, _db, current) {
        if (!injected) {
          injected = true;
          // Concurrent writer advances version 1 -> 2 before our UPDATE runs
          const bump = current.settings.with(SETTING_PREFIX, "BUMP-");
          assert.ok(bump.ok);
          const bumpRes = await runner.run(saveUc, ctxFor("acme"), {
            current,
            changed: bump.value,
          });
          assert.ok(bumpRes.ok);
        }
        const next = current.settings.with(SETTING_LIMIT, command(auth).limit);
        if (!next.ok) return err(validationUseCaseError("INVALID", next.error.message));
        const ev = events.of(ctx, SETTINGS_CHANGED_EVENT, ctx.client, { limit: command(auth).limit });
        return ok(repo.savePlan(ctx, current, next.value, ev));
      },
      auditData: auditNone(),
    };

    const attempts: number[] = [];
    const retryRes = await runner.run(retryUc, ctxFor("acme"), { limit: 777 }, {
      conflict: retryOnConflict(3, 1),
      onAttempt: (a) => attempts.push(a),
    });
    assert.ok(retryRes.ok, retryRes.ok ? "" : retryRes.error.message);
    assert.deepEqual(attempts, [1, 2]);
    assert.deepEqual(await store.get(acme, SETTING_LIMIT), { ok: true, value: 777 });
    assert.deepEqual(await store.get(acme, SETTING_PREFIX), { ok: true, value: "BUMP-" });

    // Version-checked delete: stale delete fails with STALE_AGGREGATE, fresh delete succeeds
    const loadedNow = await repo.find(iso.db, acme, acme);
    assert.ok(loadedNow.ok && loadedNow.value !== undefined);
    const snapshotV3 = loadedNow.value;

    // Advance to v4
    const curV3 = await repo.forClient(iso.db, acme);
    assert.ok(curV3.ok);
    const toV4 = curV3.value.settings.with(SETTING_FLAG, true);
    assert.ok(toV4.ok);
    assert.ok(
      (await runner.run(saveUc, ctxFor("acme"), { current: curV3.value, changed: toV4.value })).ok,
    );

    const deleteUc: UseCase<{ target: typeof snapshotV3 }, DomainEvent> = {
      name: useCaseName("delete-client-settings"),
      authorize: () => ok(Grant.public()),
      async execute(ctx, auth) {
        const ev = events.of(ctx, SETTINGS_CHANGED_EVENT, ctx.client, { deleted: true });
        return ok(remove(command(auth).target, repo, ev));
      },
      auditData: auditNone(),
    };

    const staleDel = await runner.run(
      deleteUc,
      ctxFor("acme"),
      { target: snapshotV3 },
      { conflict: failOnConflict() },
    );
    assert.ok(!staleDel.ok);
    assert.equal(staleDel.error.code, "STALE_AGGREGATE");

    const loadedV4 = await repo.find(iso.db, acme, acme);
    assert.ok(loadedV4.ok && loadedV4.value !== undefined);
    const okDel = await runner.run(deleteUc, ctxFor("acme"), { target: loadedV4.value });
    assert.ok(okDel.ok);

    // After delete, all settings revert to code defaults
    assert.deepEqual(await store.get(acme, SETTING_LIMIT), { ok: true, value: 100 });
    assert.deepEqual(await store.get(acme, SETTING_FLAG), { ok: true, value: false });
  });

  it("enforces CHECK (jsonb_typeof(settings) = 'object') and repository cross-client guard", async () => {
    await truncateTables();
    // Table CHECK constraint refuses non-object JSONB
    const badInsert = await iso.db.execute(
      "INSERT INTO fw_client_settings (client_id, version, settings) VALUES ($1, 1, '[]'::jsonb)",
      ["acme"],
    );
    assert.ok(!badInsert.ok);

    // Defense-in-depth cross-client guard on direct repository calls
    const acme = ClientId.of("acme");
    const globex = ClientId.of("globex");
    const txRes = await iso.db._client.begin("read committed");
    assert.ok(txRes.ok);
    const tx = {
      database: iso.db.name,
      query: (s: string, p?: readonly (string | number | bigint | boolean | null | Uint8Array)[]) =>
        txRes.value.query(s, p),
      execute: (s: string, p?: readonly (string | number | bigint | boolean | null | Uint8Array)[]) =>
        txRes.value.execute(s, p),
      execSimple: (s: string) => txRes.value.execSimple(s),
    };
    const insErr: Result<void, DbError> = await repo.insert(tx, acme, ClientSettings.empty(globex));
    assert.ok(!insErr.ok);
    const updErr: Result<number, DbError> = await repo.update(
      tx,
      acme,
      ClientSettings.empty(globex),
      { expected: 1, next: 2 },
    );
    assert.ok(!updErr.ok);
    const delErr: Result<number, DbError> = await repo.delete(
      tx,
      acme,
      ClientSettings.empty(globex),
      { expected: 1, next: 2 },
    );
    assert.ok(!delErr.ok);
    await txRes.value.rollback();
  });
});
