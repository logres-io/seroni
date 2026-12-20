/**
 * The wire of the admin operations the pages call (admin contract sections 4 and 10 to 12; admin-ui contract
 * section 3.2): structural copies of the server's schemas, decoded from the operations' answers. An unknown field is
 * ignored and an absent optional one is its zero value; a field of the wrong type makes the whole answer malformed,
 * which the page shows as a failure and never as a crash.
 */

const MALFORMED: unique symbol = Symbol("seroni.admin-ui.malformed");

type Json = Readonly<Record<string, unknown>>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reads the fields of one JSON object by constant names; a field of the wrong type is malformed. */
export class Reader {
  readonly #o: Json;

  constructor(o: Json) {
    this.#o = o;
  }

  #get(key: string): unknown {
    // a name written in this file, never one from the wire: an own property or nothing
    return Object.hasOwn(this.#o, key) ? this.#o[key] : undefined;
  }

  /** A text, `""` when absent or null. */
  str(key: string): string {
    const v = this.#get(key);
    if (v === undefined || v === null) return "";
    if (typeof v !== "string") throw MALFORMED;
    return v;
  }

  /** A text that may be absent: `undefined` for absent or null. */
  optStr(key: string): string | undefined {
    const v = this.#get(key);
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw MALFORMED;
    return v;
  }

  /** A whole number, `0` when absent or null. */
  int(key: string): number {
    const v = this.#get(key);
    if (v === undefined || v === null) return 0;
    if (typeof v !== "number" || !Number.isSafeInteger(v)) throw MALFORMED;
    return v;
  }

  /** A whole number that may be absent: `undefined` for absent or null. */
  optInt(key: string): number | undefined {
    const v = this.#get(key);
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isSafeInteger(v)) throw MALFORMED;
    return v;
  }

  /** A flag, `false` when absent or null. */
  bool(key: string): boolean {
    const v = this.#get(key);
    if (v === undefined || v === null) return false;
    if (typeof v !== "boolean") throw MALFORMED;
    return v;
  }

  /** A list of texts, empty when absent or null. */
  strings(key: string): string[] {
    return this.list(key, (item) => {
      if (typeof item !== "string") throw MALFORMED;
      return item;
    });
  }

  /** A list of objects read with `read`, empty when absent or null. */
  objects<T>(key: string, read: (r: Reader) => T): T[] {
    return this.list(key, (item) => {
      if (!isObject(item)) throw MALFORMED;
      return read(new Reader(item));
    });
  }

  /** One nested object read with `read`; an absent or null one reads as an empty object. */
  object<T>(key: string, read: (r: Reader) => T): T {
    const v = this.#get(key);
    if (v === undefined || v === null) return read(new Reader({}));
    if (!isObject(v)) throw MALFORMED;
    return read(new Reader(v));
  }

  /** An object of texts as a map (the names come from the wire, so never a plain object); a value that is no text is malformed. */
  stringMap(key: string): Map<string, string> {
    const v = this.#get(key);
    const out = new Map<string, string>();
    if (v === undefined || v === null) return out;
    if (!isObject(v)) throw MALFORMED;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x !== "string") throw MALFORMED;
      out.set(k, x);
    }
    return out;
  }

  /** A JSON value of any shape, as it came: `undefined` when absent (a null is `null`). */
  json(key: string): unknown {
    return this.#get(key);
  }

  list<T>(key: string, item: (v: unknown) => T): T[] {
    const v = this.#get(key);
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw MALFORMED;
    return v.map((x: unknown) => item(x));
  }
}

/**
 * Reads an answer's body with `read`: the value, or `undefined` when the text is not JSON, not an object or not
 * the shape. An empty body is an empty object (every field its zero value).
 */
export function readBody<T>(text: string, read: (r: Reader) => T): T | undefined {
  try {
    const v: unknown = text.trim() === "" ? {} : JSON.parse(text);
    if (!isObject(v)) return undefined;
    return read(new Reader(v));
  } catch (e) {
    if (e === MALFORMED || e instanceof SyntaxError) return undefined;
    throw e;
  }
}

/** A list answer (`Page<T>`): the items and the cursor of the next page. */
export interface PageOf<T> {
  readonly items: readonly T[];
  readonly nextCursor: string;
}

/** Reads a list answer with `item` for each of its items. */
export function readPage<T>(item: (r: Reader) => T): (r: Reader) => PageOf<T> {
  return (r) => ({ items: r.objects("items", item), nextCursor: r.str("nextCursor") });
}

export interface CheckView {
  readonly name: string;
  readonly status: string;
  readonly critical: boolean;
}

export function readCheck(r: Reader): CheckView {
  return { name: r.str("name"), status: r.str("status"), critical: r.bool("critical") };
}

export interface AboutView {
  readonly application: string;
  readonly framework: string;
  readonly environment: string;
  readonly startedAt: string;
  readonly ready: boolean;
  readonly checks: readonly CheckView[];
}

export function readAbout(r: Reader): AboutView {
  return {
    application: r.str("application"),
    framework: r.str("framework"),
    environment: r.str("environment"),
    startedAt: r.str("startedAt"),
    ready: r.bool("ready"),
    checks: r.objects("checks", readCheck),
  };
}

export interface ConfigSettingView {
  readonly key: string;
  readonly module: string;
  readonly type: string;
  readonly secret: boolean;
  readonly required: boolean;
  readonly state: string;
  readonly source: string;
  readonly value: string | undefined;
  readonly withheld: boolean;
  readonly description: string;
}

export function readConfigSetting(r: Reader): ConfigSettingView {
  return {
    key: r.str("key"),
    module: r.str("module"),
    type: r.str("type"),
    secret: r.bool("secret"),
    required: r.bool("required"),
    state: r.str("state"),
    source: r.str("source"),
    value: r.optStr("value"),
    withheld: r.bool("withheld"),
    description: r.str("description"),
  };
}

export interface ConfigView {
  readonly environment: string;
  readonly total: number;
  readonly set: number;
  readonly defaulted: number;
  readonly unset: number;
  readonly settings: readonly ConfigSettingView[];
  readonly health: { readonly ready: boolean; readonly checks: readonly CheckView[] };
}

export function readConfig(r: Reader): ConfigView {
  return {
    environment: r.str("environment"),
    total: r.int("total"),
    set: r.int("set"),
    defaulted: r.int("defaulted"),
    unset: r.int("unset"),
    settings: r.objects("settings", readConfigSetting),
    health: r.object("health", (h) => ({ ready: h.bool("ready"), checks: h.objects("checks", readCheck) })),
  };
}

export interface EventTypeView {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly subdomain: string;
  readonly aggregate: string;
  readonly event: string;
  readonly status: string;
  readonly versionCount: number;
}

export function readEventType(r: Reader): EventTypeView {
  return {
    id: r.str("id"),
    code: r.str("code"),
    name: r.str("name"),
    description: r.str("description"),
    subdomain: r.str("subdomain"),
    aggregate: r.str("aggregate"),
    event: r.str("event"),
    status: r.str("status"),
    versionCount: r.int("versionCount"),
  };
}

export interface SpecVersionView {
  readonly version: string;
  readonly status: string;
  readonly schema: string | undefined;
}

export interface EventTypeDetailView {
  readonly eventType: EventTypeView;
  readonly versions: readonly SpecVersionView[];
}

export function readEventTypeDetail(r: Reader): EventTypeDetailView {
  return {
    eventType: r.object("eventType", readEventType),
    versions: r.objects("versions", (v) => ({ version: v.str("version"), status: v.str("status"), schema: v.optStr("schema") })),
  };
}

export interface RoleView {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly source: string;
  readonly clientManaged: boolean;
  readonly permissionCount: number;
}

export function readRole(r: Reader): RoleView {
  return {
    id: r.str("id"),
    name: r.str("name"),
    displayName: r.str("displayName"),
    description: r.str("description"),
    source: r.str("source"),
    clientManaged: r.bool("clientManaged"),
    permissionCount: r.int("permissionCount"),
  };
}

export interface RoleDetailView {
  readonly role: RoleView;
  readonly permissions: readonly string[];
}

export function readRoleDetail(r: Reader): RoleDetailView {
  return { role: r.object("role", readRole), permissions: r.strings("permissions") };
}
