import net from "node:net";
import tls from "node:tls";
import {
  err,
  formatRfc3339,
  instantFromMillis,
  ok,
  parseRfc3339,
  systemClock,
  type Clock,
  type Context,
  type Instant,
  type Result,
  type ServiceError,
} from "@seroni/core";
import type { RedisClient, RedisError, RedisValue } from "@seroni/redis";
import {
  validateRule,
  type ClientOverride,
  type FlagState,
  type Rule,
  type Snapshot,
} from "./eval.ts";
import {
  ValueType,
  isValidFlagValue,
  parseGovernance,
  parseLifecycle,
  parseValueType,
  validateFlagDefinition,
  type FlagDefinition,
  type Governance,
  type Lifecycle,
} from "./flag.ts";
import {
  decodeRules,
  flagNotFoundError,
  flagUnavailableError,
  flagValidationError,
  clientMayChange,
  type ClientOverrideInput,
  type DeleteOverrideInput,
  type FlagManager,
  type FlagsDriver,
  type LoadSnapshotResult,
  type ManagedFlag,
  type SnapshotSource,
  type UpdateFlagInput,
  type WatchError,
} from "./source.ts";

/** What every application's default prefix starts with; see {@link redisFlagsPrefix}. */
export const DEFAULT_REDIS_PREFIX = "fw:flags:";

/**
 * The default Redis key & Pub/Sub channel prefix of an application, `fw:flags:<application>:`
 * (as in `go/flags/flagsredis`). Two applications on one Redis must not share a prefix: each start
 * would mark the other's flags as gone from the code.
 */
export function redisFlagsPrefix(application: string): string {
  return `${DEFAULT_REDIS_PREFIX}${application}:`;
}

/** How often one write is made again because others wrote in between. */
const MAX_WRITE_ATTEMPTS = 25;

/** Maximum accepted Redis prefix length (`go/flags/flagsredis`). */
export const MAX_REDIS_PREFIX_LENGTH = 100;

/**
 * Writes only while the revision is still the one the records were read at (else answers 0), then
 * raises the revision and publishes it.
 *
 * KEYS[1] = hashKey, KEYS[2] = revKey, KEYS[3] = channel
 * ARGV[1] = the revision read, ARGV[2] = number of set pairs (N), then the N field, value pairs,
 * then the fields to delete
 */
const LUA_COMMIT_UPDATES = `
if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[1] then return 0 end
local last = 2 + 2 * tonumber(ARGV[2])
for i = 3, last, 2 do redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1]) end
for i = last + 1, #ARGV do redis.call('HDEL', KEYS[1], ARGV[i]) end
local rev = redis.call('INCR', KEYS[2])
redis.call('PUBLISH', KEYS[3], tostring(rev))
return rev
`;

/** The records one write sets and the keys it deletes. */
interface Updates {
  readonly set: ReadonlyMap<string, string>;
  readonly del: readonly string[];
}

interface StoredRecord {
  key: string;
  valueType: ValueType;
  allowedValues?: string[];
  defaultBool?: boolean;
  defaultEnum?: string;
  description?: string;
  lifecycle: Lifecycle;
  governance: Governance;
  exposeToClient?: boolean;
  reviewAfter?: string;
  inCode: boolean;
  killed: boolean;
  defaultValue?: unknown;
  salt: string;
  rules?: Rule[];
  overrides?: Record<string, ClientOverride>;
  version: number;
  updatedAt: string;
}

function mapRedisErr(prefix: string, e: RedisError): ServiceError {
  return flagUnavailableError(`${prefix}: ${e.message}`);
}

function parseIsoInstant(raw: string): Instant {
  const parsed = parseRfc3339(raw);
  if (parsed.ok) return parsed.value;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? instantFromMillis(ms) : instantFromMillis(0);
}

function recordToManaged(rec: StoredRecord): Result<ManagedFlag, ServiceError> {
  const vt = parseValueType(rec.valueType);
  if (!vt) {
    return err(flagUnavailableError(`flagsredis: invalid valueType '${String(rec.valueType)}' for '${rec.key}'`));
  }
  const lc = parseLifecycle(rec.lifecycle);
  if (!lc) {
    return err(flagUnavailableError(`flagsredis: invalid lifecycle '${String(rec.lifecycle)}' for '${rec.key}'`));
  }
  const gov = parseGovernance(rec.governance);
  if (!gov) {
    return err(flagUnavailableError(`flagsredis: invalid governance '${String(rec.governance)}' for '${rec.key}'`));
  }

  const defaultValue = vt === ValueType.BOOL ? Boolean(rec.defaultBool) : String(rec.defaultEnum ?? "");
  const overrides: Record<string, ClientOverride> = {};
  for (const [cid, ov] of Object.entries(rec.overrides ?? {})) {
    overrides[cid] = { ...ov, subRules: decodeRules(ov.subRules) };
  }

  return ok({
    definition: {
      key: rec.key,
      valueType: vt,
      allowedValues: rec.allowedValues ? [...rec.allowedValues] : [],
      defaultValue,
      description: rec.description ?? "",
      lifecycle: lc,
      governance: gov,
      exposeToClient: Boolean(rec.exposeToClient),
      ...(rec.reviewAfter !== undefined && rec.reviewAfter.length > 0
        ? { reviewAfter: rec.reviewAfter }
        : {}),
    },
    inCode: Boolean(rec.inCode),
    state: {
      key: rec.key,
      valueType: vt,
      killed: Boolean(rec.killed),
      ...(rec.defaultValue !== undefined && rec.defaultValue !== null
        ? { defaultValue: rec.defaultValue }
        : {}),
      salt: rec.salt ?? rec.key,
      rules: decodeRules(rec.rules),
      clientOverrides: overrides,
    },
    version: Number(rec.version ?? 1),
    updatedAt: parseIsoInstant(rec.updatedAt ?? ""),
  });
}

function managedToRecord(mf: ManagedFlag): StoredRecord {
  const rec: StoredRecord = {
    key: mf.definition.key,
    valueType: mf.definition.valueType,
    ...(mf.definition.allowedValues.length > 0
      ? { allowedValues: [...mf.definition.allowedValues] }
      : {}),
    ...(mf.definition.valueType === ValueType.BOOL
      ? { defaultBool: Boolean(mf.definition.defaultValue) }
      : { defaultEnum: String(mf.definition.defaultValue) }),
    ...(mf.definition.description.length > 0 ? { description: mf.definition.description } : {}),
    lifecycle: mf.definition.lifecycle,
    governance: mf.definition.governance,
    ...(mf.definition.exposeToClient ? { exposeToClient: true } : {}),
    ...(mf.definition.reviewAfter !== undefined ? { reviewAfter: mf.definition.reviewAfter } : {}),
    inCode: mf.inCode,
    killed: Boolean(mf.state.killed),
    ...(mf.state.defaultValue !== undefined ? { defaultValue: mf.state.defaultValue } : {}),
    salt: mf.state.salt ?? mf.definition.key,
    ...(mf.state.rules && mf.state.rules.length > 0 ? { rules: [...mf.state.rules] } : {}),
    overrides: mf.state.clientOverrides ? { ...mf.state.clientOverrides } : {},
    version: mf.version,
    updatedAt: formatRfc3339(mf.updatedAt),
  };
  return rec;
}

// ---- Lightweight RESP2 Pub/Sub subscriber for live watch ----

function encodeResp(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, "utf8")];
  for (const arg of args) {
    const buf = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${buf.byteLength}\r\n`, "utf8"), buf, Buffer.from("\r\n", "utf8"));
  }
  return Buffer.concat(parts);
}

type RespParse =
  | { readonly done: false }
  | {
      readonly done: true;
      readonly consumed: number;
      readonly isError: boolean;
      readonly value: RedisValue;
      readonly errorMessage?: string;
    };

function findCrlf(buf: Buffer, offset: number): number {
  for (let i = offset; i < buf.byteLength - 1; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

function parseResp(buf: Buffer, offset: number): RespParse {
  if (offset >= buf.byteLength) return { done: false };
  const prefix = buf[offset];
  const crlf = findCrlf(buf, offset + 1);
  if (crlf < 0) return { done: false };
  const header = buf.toString("utf8", offset + 1, crlf);
  const next = crlf + 2;
  switch (prefix) {
    case 43: // '+'
      return { done: true, consumed: next - offset, isError: false, value: header };
    case 45: // '-'
      return {
        done: true,
        consumed: next - offset,
        isError: true,
        value: null,
        errorMessage: header,
      };
    case 58: // ':'
      return { done: true, consumed: next - offset, isError: false, value: Number(header) };
    case 36: {
      // '$'
      const len = Number(header);
      if (len < 0) return { done: true, consumed: next - offset, isError: false, value: null };
      const end = next + len + 2;
      if (buf.byteLength < end) return { done: false };
      return {
        done: true,
        consumed: end - offset,
        isError: false,
        value: buf.toString("utf8", next, next + len),
      };
    }
    case 42: {
      // '*'
      const count = Number(header);
      if (count < 0) return { done: true, consumed: next - offset, isError: false, value: null };
      const items: RedisValue[] = [];
      let cursor = next;
      for (let i = 0; i < count; i++) {
        const sub = parseResp(buf, cursor);
        if (!sub.done) return { done: false };
        if (sub.isError) {
          return {
            done: true,
            consumed: cursor + sub.consumed - offset,
            isError: true,
            value: null,
            errorMessage: sub.errorMessage ?? "Redis error",
          };
        }
        items.push(sub.value);
        cursor += sub.consumed;
      }
      return { done: true, consumed: cursor - offset, isError: false, value: items };
    }
    default:
      return {
        done: true,
        consumed: next - offset,
        isError: true,
        value: null,
        errorMessage: `Unexpected RESP prefix byte: ${prefix}`,
      };
  }
}

function subscribeRedisChannel(
  urlStr: string,
  passwordOverride: string | undefined,
  channel: string,
  onChange: () => void,
  signal: AbortSignal,
): Promise<Result<void, WatchError>> {
  if (signal.aborted) {
    return Promise.resolve(ok(undefined));
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch (e: unknown) {
    return Promise.resolve(
      err({
        kind: "error",
        error: flagUnavailableError(
          `flagsredis: invalid subscriberUrl: ${e instanceof Error ? e.message : String(e)}`,
        ),
      }),
    );
  }

  const useTls = parsed.protocol === "rediss:";
  const host = parsed.hostname || "127.0.0.1";
  const port = parsed.port ? Number(parsed.port) : 6379;
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const urlPass = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const password = passwordOverride !== undefined ? passwordOverride : urlPass;
  const pathDb = parsed.pathname.replace(/^\//, "");
  const db = pathDb.length > 0 ? Number(pathDb) : 0;

  return new Promise((resolve) => {
    let settled = false;
    let recvBuf: Buffer = Buffer.alloc(0);
    let handshakeStep = 0; // tracks AUTH / SELECT responses before SUBSCRIBE

    const finish = (res: Result<void, WatchError>): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (!socket.destroyed) socket.destroy();
      resolve(res);
    };

    const onAbort = (): void => {
      finish(ok(undefined));
    };

    const socket = useTls
      ? tls.connect({ host, port })
      : net.createConnection({ host, port });

    socket.setNoDelay(true);
    signal.addEventListener("abort", onAbort, { once: true });

    const onConnect = (): void => {
      if (signal.aborted) {
        finish(ok(undefined));
        return;
      }
      if (password && password.length > 0) {
        handshakeStep++;
        const authArgs =
          username && username.length > 0
            ? ["AUTH", username, password]
            : ["AUTH", password];
        socket.write(encodeResp(authArgs));
      }
      if (Number.isInteger(db) && db > 0) {
        handshakeStep++;
        socket.write(encodeResp(["SELECT", String(db)]));
      }
      socket.write(encodeResp(["SUBSCRIBE", channel]));
    };

    socket.once(useTls ? "secureConnect" : "connect", onConnect);

    socket.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      recvBuf = recvBuf.byteLength === 0 ? buf : Buffer.concat([recvBuf, buf]);
      while (recvBuf.byteLength > 0) {
        const frame = parseResp(recvBuf, 0);
        if (!frame.done) break;
        recvBuf = recvBuf.subarray(frame.consumed);
        if (frame.isError) {
          finish(
            err({
              kind: "error",
              error: flagUnavailableError(
                `flagsredis: subscribe ${channel}: ${frame.errorMessage ?? "error"}`,
              ),
            }),
          );
          return;
        }
        if (handshakeStep > 0) {
          handshakeStep--;
          continue;
        }
        if (Array.isArray(frame.value) && frame.value.length >= 3) {
          const kind = frame.value[0];
          if (kind === "subscribe" || kind === "message") {
            onChange();
          }
        }
      }
    });

    socket.on("error", (e: Error) => {
      if (signal.aborted) {
        finish(ok(undefined));
      } else {
        finish(
          err({
            kind: "error",
            error: flagUnavailableError(`flagsredis: pubsub error: ${e.message}`),
          }),
        );
      }
    });

    socket.on("close", () => {
      if (signal.aborted) {
        finish(ok(undefined));
      } else {
        finish(
          err({
            kind: "error",
            error: flagUnavailableError("flagsredis: pubsub connection closed"),
          }),
        );
      }
    });
  });
}

export interface RedisFlagStoreOptions {
  /** The application's code, which gives the default prefix ({@link redisFlagsPrefix}). */
  readonly application?: string;
  /** Key & Pub/Sub channel prefix (default: the application's own, max 100 chars). */
  readonly prefix?: string;
  readonly clock?: Clock;
  /**
   * Optional Redis URL for a dedicated RESP2 `SUBSCRIBE` connection.
   * When omitted, `watch()` returns `{ kind: "unsupported" }` and `Flags` falls back to polling.
   */
  readonly subscriberUrl?: string;
  readonly subscriberPassword?: string;
}

/**
 * Redis feature-flag driver (`docs/contracts/flags.md` §5, `go/flags/flagsredis`):
 * stores flag records in a Redis hash (`<prefix>flags`), tracks a monotonic revision counter
 * (`<prefix>rev`), and publishes wake-ups on Pub/Sub channel `<prefix>changed`.
 *
 * A write goes through only while the revision is the one its records were read at, and is
 * otherwise read and made again, so a start-up sync cannot undo what an operator changed meanwhile.
 */
export class RedisFlagStore implements SnapshotSource, FlagManager {
  readonly driverName = "redis";
  readonly hashKey: string;
  readonly revKey: string;
  readonly channel: string;

  readonly #client: RedisClient;
  readonly #clock: Clock;
  readonly #subscriberUrl: string | undefined;
  readonly #subscriberPassword: string | undefined;

  private constructor(
    client: RedisClient,
    prefix: string,
    clock: Clock,
    subscriberUrl?: string,
    subscriberPassword?: string,
  ) {
    this.#client = client;
    this.hashKey = `${prefix}flags`;
    this.revKey = `${prefix}rev`;
    this.channel = `${prefix}changed`;
    this.#clock = clock;
    this.#subscriberUrl = subscriberUrl;
    this.#subscriberPassword = subscriberPassword;
  }

  /** Validates prefix and constructs a `RedisFlagStore`. */
  static create(
    client: RedisClient,
    opts?: RedisFlagStoreOptions,
  ): Result<RedisFlagStore, ServiceError> {
    const application = opts?.application?.trim() ?? "";
    if (opts?.prefix === undefined && application === "") {
      return err(
        flagValidationError(
          "flagsredis: name the application (or a prefix); two applications on one Redis must not share their flags",
        ),
      );
    }
    const prefix = opts?.prefix ?? redisFlagsPrefix(application);
    if (prefix.trim().length === 0) {
      return err(flagValidationError("flagsredis: prefix must not be blank"));
    }
    let codePoints = 0;
    for (const _ of prefix) codePoints++;
    if (codePoints > MAX_REDIS_PREFIX_LENGTH) {
      return err(
        flagValidationError(
          `flagsredis: prefix length ${codePoints} exceeds ${MAX_REDIS_PREFIX_LENGTH}`,
        ),
      );
    }
    return ok(
      new RedisFlagStore(
        client,
        prefix,
        opts?.clock ?? systemClock(),
        opts?.subscriberUrl,
        opts?.subscriberPassword,
      ),
    );
  }

  async load(sinceRevision: string): Promise<Result<LoadSnapshotResult, ServiceError>> {
    const revRes = await this.#client.get(this.revKey);
    if (!revRes.ok) {
      return err(mapRedisErr("flagsredis: read revision", revRes.error));
    }
    const rev = revRes.value ?? "0";
    if (sinceRevision.length > 0 && sinceRevision === rev) {
      return ok({ changed: false });
    }
    const listRes = await this.listFlags();
    if (!listRes.ok) return listRes;
    const states: FlagState[] = listRes.value.map((m) => m.state);
    const snapshot: Snapshot = {
      revision: rev,
      flags: states,
    };
    return ok({ changed: true, snapshot });
  }

  async watch(onChange: () => void, signal: AbortSignal): Promise<Result<void, WatchError>> {
    if (!this.#subscriberUrl) {
      return err({ kind: "unsupported" });
    }
    return subscribeRedisChannel(
      this.#subscriberUrl,
      this.#subscriberPassword,
      this.channel,
      onChange,
      signal,
    );
  }

  async syncDefinitions(defs: readonly FlagDefinition[]): Promise<Result<void, ServiceError>> {
    const validated: FlagDefinition[] = [];
    for (const d of defs) {
      const v = validateFlagDefinition(d);
      if (!v.ok) return v;
      validated.push(v.value);
    }

    return this.#write(async () => {
      const existing = await this.#loadAllMap();
      return existing.ok ? ok({ set: this.#declared(validated, existing.value), del: [] }) : existing;
    });
  }

  /** Every record the definitions change: what the code decides is new, all else is as stored. */
  #declared(
    validated: readonly FlagDefinition[],
    existing: ReadonlyMap<string, StoredRecord>,
  ): ReadonlyMap<string, string> {
    const nowIso = formatRfc3339(this.#clock.now());
    const seen = new Set<string>();
    const updates = new Map<string, string>();

    for (const d of validated) {
      seen.add(d.key);
      const prev = existing.get(d.key);
      const rec: StoredRecord = prev
        ? { ...prev }
        : {
            key: d.key,
            valueType: d.valueType,
            lifecycle: d.lifecycle,
            governance: d.governance,
            inCode: true,
            killed: false,
            salt: d.key,
            overrides: {},
            version: 1,
            updatedAt: nowIso,
          };

      rec.valueType = d.valueType;
      if (d.allowedValues.length > 0) {
        rec.allowedValues = [...d.allowedValues];
      } else {
        delete rec.allowedValues;
      }
      if (d.valueType === ValueType.BOOL) {
        rec.defaultBool = Boolean(d.defaultValue);
        delete rec.defaultEnum;
      } else {
        rec.defaultEnum = String(d.defaultValue);
        delete rec.defaultBool;
      }
      if (d.description.length > 0) {
        rec.description = d.description;
      } else {
        delete rec.description;
      }
      rec.lifecycle = d.lifecycle;
      rec.governance = d.governance;
      if (d.exposeToClient) {
        rec.exposeToClient = true;
      } else {
        delete rec.exposeToClient;
      }
      if (d.reviewAfter !== undefined) {
        rec.reviewAfter = d.reviewAfter;
      } else {
        delete rec.reviewAfter;
      }
      rec.inCode = true;
      rec.updatedAt = nowIso;
      updates.set(d.key, JSON.stringify(rec));
    }

    for (const [k, rec] of existing.entries()) {
      if (!seen.has(k) && rec.inCode) {
        const orphaned: StoredRecord = {
          ...rec,
          inCode: false,
          updatedAt: nowIso,
        };
        updates.set(k, JSON.stringify(orphaned));
      }
    }

    return updates;
  }

  async listFlags(): Promise<Result<readonly ManagedFlag[], ServiceError>> {
    const allRes = await this.#loadAllMap();
    if (!allRes.ok) return allRes;
    const keys = [...allRes.value.keys()].sort();
    const out: ManagedFlag[] = [];
    for (const k of keys) {
      const rec = allRes.value.get(k);
      if (!rec) continue;
      const m = recordToManaged(rec);
      if (!m.ok) return m;
      out.push(m.value);
    }
    return ok(out);
  }

  async getFlag(key: string): Promise<Result<ManagedFlag, ServiceError>> {
    const res = await this.#client.command("HGET", this.hashKey, key);
    if (!res.ok) {
      return err(mapRedisErr(`flagsredis: get '${key}'`, res.error));
    }
    if (res.value === null) {
      return err(flagNotFoundError(key));
    }
    const raw = String(res.value);
    let rec: StoredRecord;
    try {
      rec = JSON.parse(raw) as StoredRecord;
    } catch (e: unknown) {
      return err(
        flagUnavailableError(
          `flagsredis: decode '${key}': ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
    return recordToManaged(rec);
  }

  async updateFlag(
    _ctx: Context,
    key: string,
    input: UpdateFlagInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    return this.#change(key, (mf) => {
      if (input.setDefault && !isValidFlagValue(mf.definition, input.defaultValue)) {
        return err(flagValidationError(`invalid default value for '${key}'`));
      }
      if (input.setRules && input.rules) {
        for (const r of input.rules) {
          const v = validateRule(r, mf.definition);
          if (!v.ok) return v;
        }
      }

      const nextDefault = input.clearDefault
        ? undefined
        : input.setDefault
          ? input.defaultValue
          : mf.state.defaultValue;

      const updated: ManagedFlag = {
        definition: mf.definition,
        inCode: mf.inCode,
        state: {
          ...mf.state,
          killed: input.killed !== undefined ? input.killed : (mf.state.killed ?? false),
          ...(nextDefault !== undefined ? { defaultValue: nextDefault } : { defaultValue: undefined }),
          rules: input.setRules ? [...(input.rules ?? [])] : [...(mf.state.rules ?? [])],
        },
        version: mf.version + 1,
        updatedAt: this.#clock.now(),
      };

      return ok(updated);
    });
  }

  async setClientOverride(
    _ctx: Context,
    key: string,
    clientId: string,
    input: ClientOverrideInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    if (clientId.trim().length === 0) {
      return err(flagValidationError("client id is required"));
    }
    return this.#change(key, (mf) => {
      if (input.setValue && !isValidFlagValue(mf.definition, input.value)) {
        return err(flagValidationError(`invalid override value for '${key}'`));
      }
      if (input.setSubRules && input.subRules) {
        for (const r of input.subRules) {
          const v = validateRule(r, mf.definition);
          if (!v.ok) return v;
        }
      }

      const overrides: Record<string, ClientOverride> = {
        ...(mf.state.clientOverrides ?? {}),
      };
      const prev = overrides[clientId] ?? {};
      if (input.asClient) {
        const may = clientMayChange(mf.definition, prev);
        if (!may.ok) return may;
      }
      const nextValue = input.clearValue
        ? undefined
        : input.setValue
          ? input.value
          : prev.value;
      const nextSubRules = input.setSubRules
        ? [...(input.subRules ?? [])]
        : [...(prev.subRules ?? [])];
      const nextLocked = input.locked !== undefined ? input.locked : (prev.locked ?? false);
      const nextAlias =
        input.clientIdentifier !== undefined && input.clientIdentifier.length > 0
          ? input.clientIdentifier
          : prev.clientIdentifier;

      overrides[clientId] = {
        ...(nextAlias !== undefined ? { clientIdentifier: nextAlias } : {}),
        locked: nextLocked,
        ...(nextValue !== undefined ? { value: nextValue } : {}),
        subRules: nextSubRules,
      };

      const updated: ManagedFlag = {
        definition: mf.definition,
        inCode: mf.inCode,
        state: {
          ...mf.state,
          clientOverrides: overrides,
        },
        version: mf.version + 1,
        updatedAt: this.#clock.now(),
      };

      return ok(updated);
    });
  }

  async deleteClientOverride(
    _ctx: Context,
    key: string,
    clientId: string,
    input?: DeleteOverrideInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    return this.#change(key, (mf) => {
      const overrides: Record<string, ClientOverride> = {
        ...(mf.state.clientOverrides ?? {}),
      };
      if (input?.asClient) {
        const may = clientMayChange(mf.definition, overrides[clientId]);
        if (!may.ok) return may;
      }
      delete overrides[clientId];

      const updated: ManagedFlag = {
        definition: mf.definition,
        inCode: mf.inCode,
        state: {
          ...mf.state,
          clientOverrides: overrides,
        },
        version: mf.version + 1,
        updatedAt: this.#clock.now(),
      };

      return ok(updated);
    });
  }

  async deleteOrphan(_ctx: Context, key: string): Promise<Result<void, ServiceError>> {
    return this.#write(async () => {
      const current = await this.getFlag(key);
      if (!current.ok) return current;
      if (current.value.inCode) {
        return err(flagValidationError(`cannot delete flag '${key}' still declared in code`));
      }
      return ok({ set: new Map(), del: [key] });
    });
  }

  async #loadAllMap(): Promise<Result<Map<string, StoredRecord>, ServiceError>> {
    const res = await this.#client.command("HGETALL", this.hashKey);
    if (!res.ok) {
      return err(mapRedisErr("flagsredis: hgetall", res.error));
    }
    const out = new Map<string, StoredRecord>();
    if (!Array.isArray(res.value)) {
      return ok(out);
    }
    for (let i = 0; i + 1 < res.value.length; i += 2) {
      const k = String(res.value[i]);
      const v = String(res.value[i + 1]);
      try {
        out.set(k, JSON.parse(v) as StoredRecord);
      } catch (e: unknown) {
        return err(
          flagUnavailableError(
            `flagsredis: decode '${k}': ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      }
    }
    return ok(out);
  }

  /** Reads one flag and writes back what `edit` makes of it. */
  async #change(
    key: string,
    edit: (mf: ManagedFlag) => Result<ManagedFlag, ServiceError>,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    let changed: Result<ManagedFlag, ServiceError> = err(flagNotFoundError(key));
    const written = await this.#write(async () => {
      const current = await this.getFlag(key);
      changed = current.ok ? edit(current.value) : current;
      if (!changed.ok) return changed;
      return ok({ set: new Map([[key, JSON.stringify(managedToRecord(changed.value))]]), del: [] });
    });
    return written.ok ? changed : written;
  }

  /**
   * Makes one change of the store. `work` reads what it needs and answers what to write; it runs
   * again when another writer raised the revision meanwhile, so it must have no effect of its own.
   */
  async #write(work: () => Promise<Result<Updates, ServiceError>>): Promise<Result<void, ServiceError>> {
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      // The revision first: a write after this line makes the commit refuse.
      const rev = await this.#client.get(this.revKey);
      if (!rev.ok) return err(mapRedisErr("flagsredis: read revision", rev.error));
      const updates = await work();
      if (!updates.ok) return updates;
      const { set, del } = updates.value;
      const args = [rev.value ?? "0", String(set.size)];
      for (const [k, v] of set) args.push(k, v);
      args.push(...del);
      const done = await this.#client.evalSha(
        LUA_COMMIT_UPDATES,
        [this.hashKey, this.revKey, this.channel],
        args,
      );
      if (!done.ok) return err(mapRedisErr("flagsredis: write", done.error));
      if (Number(done.value) !== 0) return ok(undefined);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 * attempt));
    }
    return err(flagUnavailableError("flagsredis: write: others changed the flags the whole time"));
  }
}

/** Validates options and wraps a `RedisFlagStore` as a `FlagsDriver` for `buildFlags`. */
export function redisFlagsDriver(
  client: RedisClient,
  opts?: RedisFlagStoreOptions,
): Result<FlagsDriver, ServiceError> {
  const storeRes = RedisFlagStore.create(client, opts);
  if (!storeRes.ok) return storeRes;
  return ok({
    name: "redis",
    source: storeRes.value,
    manager: storeRes.value,
  });
}
