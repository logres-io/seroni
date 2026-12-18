import {
  Setting,
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type Secret,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { Pushes } from "./pushes.ts";
import type { Rule } from "./rules.ts";
import { TicketKeys } from "./tickets.ts";
import { MAX_DATA_BYTES } from "./topics.ts";

export const MODULE_ID = "push" as const;

/** The only value of `push.driver` (push contract section 18). */
export const PUSH_DRIVER = "platform" as const;

/** The start-up problem on `push.driver` for a hosting driver (`postgres`, `redis`, `memory`). */
export const HOSTING_REFUSED =
  "a service does not host push streams (ruling 2026-12-18): remove push.driver or set it to platform; the Logres push gateway delivers";

const HOSTING_DRIVERS: readonly string[] = ["postgres", "redis", "memory"];

/** Configuration settings declared under component `push`. */
export const PushSettings = {
  DRIVER: Setting.string(
    "push.driver",
    "Where pushes go: platform, the only value (PUSH rows in the outbox, delivered by the Logres push gateway).",
  ).default(PUSH_DRIVER),
  MAX_DATA_BYTES: Setting.integer("push.max-data-bytes", "The largest data of a push in bytes (1 to 65536).").default(16384),
  TICKET_KEY: Setting.secret(
    "push.ticket.key",
    "Required. <kid>:<base64url 32-byte Ed25519 seed>, comma separated, the signing key first (at most 2).",
  ).optional(),
} as const;

const IGNORED = "Ignored: a host setting, and a service does not host push streams (ruling 2026-12-18).";

/**
 * The host settings of push contract section 10. A service reads them only to warn, once, that the
 * ones set are ignored, so a configuration written for a hosting service still starts.
 */
export const IGNORED_HOST_SETTINGS = {
  REDIS_INSTANCE: Setting.string("push.redis-instance", IGNORED).optional(),
  RETENTION: Setting.string("push.retention", IGNORED).optional(),
  MAX_TOPICS: Setting.string("push.max-topics", IGNORED).optional(),
  RELAY_BATCH: Setting.string("push.relay.batch", IGNORED).optional(),
  RELAY_INTERVAL: Setting.string("push.relay.interval", IGNORED).optional(),
  RELAY_LEASE: Setting.string("push.relay.lease", IGNORED).optional(),
  STREAM_BUFFER: Setting.string("push.stream.buffer", IGNORED).optional(),
  STREAM_MAX_LIFETIME: Setting.string("push.stream.max-lifetime", IGNORED).optional(),
  RECENT: Setting.string("push.recent", IGNORED).optional(),
  MAX_STREAMS: Setting.string("push.max-streams", IGNORED).optional(),
  MAX_STREAMS_PER_PRINCIPAL: Setting.string("push.max-streams-per-principal", IGNORED).optional(),
  STREAM_SECRET: Setting.secret("push.stream.secret", IGNORED).optional(),
} as const;

export interface PushDeclared {
  readonly rules: readonly Rule[];
  readonly driver: SettingHandle<string, "present">;
  readonly maxData: SettingHandle<number, "present">;
  readonly ticketKey: SettingHandle<Secret, "optional">;
  readonly ignored: readonly SettingHandle<unknown, "optional">[];
}

/**
 * Declares the `push.*` settings; `rules` are the topic rules of the application, which the gateway
 * receives. The module contributes no migrations: a database that ran the old `push` set keeps its
 * `fw_push_*` tables unused (push contract section 18, item 8).
 */
export function pushModule(rules: readonly Rule[] = []): Module<PushDeclared> {
  return {
    id: MODULE_ID,
    declare(d: Declarations): PushDeclared {
      const { STREAM_SECRET, ...plain } = IGNORED_HOST_SETTINGS;
      return {
        rules: [...rules],
        driver: d.setting(PushSettings.DRIVER),
        maxData: d.setting(PushSettings.MAX_DATA_BYTES),
        ticketKey: d.setting(PushSettings.TICKET_KEY),
        ignored: [...Object.values(plain).map((s) => d.setting(s)), d.setting(STREAM_SECRET)],
      };
    },
  };
}

export interface BuildPushesOptions {
  readonly boot: Boot;
  readonly declared: PushDeclared;
  /** The application code: the first segment of every topic and the `iss` of the tickets (default `boot.appName`). */
  readonly application?: string;
}

/**
 * Builds the module: reads and checks the settings, every problem at once. `push.driver` other than
 * `platform` is a problem ({@link HOSTING_REFUSED} for a hosting driver); `push.ticket.key` is
 * required; the host settings that are set are named in one warning. Starts nothing.
 */
export function buildPushes(opts: BuildPushesOptions): Result<Pushes, StartupError> {
  const { boot, declared: d } = opts;
  const problems: StartupProblem[] = [];
  const add = (key: string, message: string): void => {
    problems.push({ module: MODULE_ID, key, message });
  };

  const driver = boot.read(d.driver).trim();
  if (HOSTING_DRIVERS.includes(driver)) add(d.driver.key, HOSTING_REFUSED);
  else if (driver !== PUSH_DRIVER) add(d.driver.key, `must be ${PUSH_DRIVER}, was '${driver}'`);

  const maxData = boot.read(d.maxData);
  if (maxData < 1 || maxData > MAX_DATA_BYTES) add(d.maxData.key, `must be from 1 to ${MAX_DATA_BYTES}`);

  const application = opts.application ?? boot.appName;
  if (!/^[a-z][a-z0-9-]*$/.test(application)) {
    add("application", `'${application}' is not an application code: [a-z][a-z0-9-]*`);
  }

  let keys: TicketKeys | undefined;
  const keyRaw = boot.read(d.ticketKey)?.reveal();
  if (keyRaw === undefined || keyRaw === "") {
    add(d.ticketKey.key, "is required: <kid>:<base64url 32-byte seed>");
  } else {
    const parsed = TicketKeys.parse(keyRaw);
    if (typeof parsed === "string") add(d.ticketKey.key, parsed);
    else keys = parsed;
  }

  if (problems.length > 0 || keys === undefined) return err(startupError(problems));

  const set = d.ignored.filter((h) => boot.read(h) !== undefined).map((h) => h.key);
  if (set.length > 0) {
    boot.logger.warn(
      `push: ignored, a service does not host push streams (ruling 2026-12-18): ${set.join(", ")}`,
      { keys: set },
    );
  }

  return ok(new Pushes({ application, clock: boot.clock, ids: boot.ids, logger: boot.logger, keys, rules: d.rules, maxData }));
}
