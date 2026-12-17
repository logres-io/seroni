import type { Context, Permission } from "@seroni/core";
import type { SchemaBase } from "@seroni/schema";
import type { HttpMiddleware } from "./types.ts";

type ParamMap = Readonly<Record<string, SchemaBase<unknown>>>;
type NoParams = Readonly<Record<never, never>>;

/** A documented failure every operation of a group may answer. */
export interface GroupError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** What a group requires of its callers: a resolved context, and optionally a permission and the operators-only mark. */
export interface GroupAuth {
  readonly context: true;
  readonly permission?: Permission;
  readonly operatorsOnly?: true;
}

export interface GroupOptions<GP extends ParamMap, A extends GroupAuth | undefined> {
  /** Literal or `{name}` segments, starting with `/` and not ending with `/`; added to the parent's. */
  readonly prefix?: string;
  readonly module?: string;
  /** `[a-z][a-z0-9-]*`; the group's come before an operation's own. */
  readonly tags?: readonly string[];
  /** The permission is the read one: a GET without its own takes it, a write must state its own. Operators-only cannot be lifted. */
  readonly auth?: A;
  /** Documented on every operation; an operation's error of the same status and code replaces it. */
  readonly errors?: readonly GroupError[];
  /** Run outside an operation's own middleware. */
  readonly middleware?: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
  /** As a route's own, which can say otherwise. */
  readonly acceptForms?: boolean;
  readonly openToHeldClients?: boolean;
  /** Schemas of the parameters in the prefix; an operation does not declare them again. */
  readonly params?: GP;
}

/** The resolved, frozen content of a group. */
export interface GroupData {
  readonly prefix: string;
  readonly module?: string;
  readonly tags: readonly string[];
  readonly secured: boolean;
  readonly permission?: Permission;
  readonly operatorsOnly: boolean;
  readonly errors: readonly GroupError[];
  readonly middleware: readonly HttpMiddleware[];
  readonly maxBodyBytes?: number;
  readonly acceptForms?: boolean;
  readonly openToHeldClients?: boolean;
  readonly params: ParamMap;
  readonly problems: readonly string[];
}

/** The place of an operation in a group, from `group.at(suffix)`. */
export interface Place<GP extends ParamMap = NoParams, GS extends boolean = boolean> {
  readonly place: true;
  readonly group: GroupData;
  readonly suffix: string;
  readonly _params?: GP;
  readonly _secured?: GS;
}

export interface Group<GP extends ParamMap = NoParams, GS extends boolean = false> {
  readonly data: GroupData;
  readonly prefix: string;
  /** A nested group: the prefix follows this one's, and it starts with every default of this one. */
  group<CP extends ParamMap = NoParams, CA extends GroupAuth | undefined = undefined>(
    options?: GroupOptions<CP, CA>,
  ): Group<GP & CP, GS extends true ? true : CA extends GroupAuth ? true : false>;
  /** Where an operation sits: `suffix` is empty or starts with `/`. */
  at(suffix?: string): Place<GP, GS>;
}

const PARAM_IN_PREFIX = /\{([A-Za-z][A-Za-z0-9]*)\}|:([A-Za-z][A-Za-z0-9]*)/g;

function prefixProblems(prefix: string): string[] {
  if (prefix === "") return [];
  if (!prefix.startsWith("/")) return [`group prefix '${prefix}' must start with /`];
  if (prefix.endsWith("/")) return [`group prefix '${prefix}' must not end with /`];
  return [];
}

function extend(parent: GroupData | undefined, o: GroupOptions<ParamMap, GroupAuth | undefined>): GroupData {
  const own = o.prefix ?? "";
  const tags = [...(parent?.tags ?? [])];
  for (const t of o.tags ?? []) if (!tags.includes(t)) tags.push(t);
  const errors = [...(parent?.errors ?? [])];
  for (const e of o.errors ?? []) {
    const at = errors.findIndex((x) => x.status === e.status && x.code === e.code);
    if (at >= 0) errors[at] = e;
    else errors.push(e);
  }
  const permission = o.auth?.permission ?? parent?.permission;
  const maxBodyBytes = o.maxBodyBytes ?? parent?.maxBodyBytes;
  const module = o.module ?? parent?.module;
  const acceptForms = o.acceptForms ?? parent?.acceptForms;
  const openToHeldClients = o.openToHeldClients ?? parent?.openToHeldClients;
  return Object.freeze({
    prefix: (parent?.prefix ?? "") + own,
    ...(module !== undefined ? { module } : {}),
    tags: Object.freeze(tags),
    secured: o.auth !== undefined || parent?.secured === true,
    ...(permission !== undefined ? { permission } : {}),
    operatorsOnly: o.auth?.operatorsOnly === true || parent?.operatorsOnly === true,
    errors: Object.freeze(errors),
    middleware: Object.freeze([...(parent?.middleware ?? []), ...(o.middleware ?? [])]),
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(acceptForms !== undefined ? { acceptForms } : {}),
    ...(openToHeldClients !== undefined ? { openToHeldClients } : {}),
    params: Object.freeze({ ...(parent?.params ?? {}), ...(o.params ?? {}) }),
    problems: Object.freeze([...(parent?.problems ?? []), ...prefixProblems(own)]),
  });
}

function wrap<GP extends ParamMap, GS extends boolean>(data: GroupData): Group<GP, GS> {
  return Object.freeze({
    data,
    prefix: data.prefix,
    group: (options = {}) =>
      wrap(extend(data, options as GroupOptions<ParamMap, GroupAuth | undefined>)) as never,
    at: (suffix = ""): Place<GP, GS> => Object.freeze({ place: true, group: data, suffix }),
  });
}

/**
 * An immutable set of operations sharing a path prefix and defaults (OpenAPI contract section 14).
 * Extending or nesting returns a new group; a group registers nothing. A mistake in a prefix or a
 * suffix is a start-up problem, never a throw. `group()` is the root: no prefix, no defaults.
 */
export function group<GP extends ParamMap = NoParams, A extends GroupAuth | undefined = undefined>(
  options: GroupOptions<GP, A> = {},
): Group<GP, A extends GroupAuth ? true : false> {
  return wrap(extend(undefined, options as GroupOptions<ParamMap, GroupAuth | undefined>));
}

export interface ResolvedPlace {
  readonly path: string;
  readonly group: GroupData;
  /** A malformed prefix or suffix. */
  readonly problems: readonly string[];
  /** Parameters of the prefix the group does not declare. */
  readonly undeclared: readonly string[];
}

/** The full path of a place: resolved when the route or operation is built, never at mount time. */
export function resolvePlace(place: Place): ResolvedPlace {
  const problems = [...place.group.problems];
  if (place.suffix !== "" && !place.suffix.startsWith("/")) {
    problems.push(`the suffix '${place.suffix}' given to at must be empty or start with /`);
  }
  const undeclared: string[] = [];
  for (const m of place.group.prefix.matchAll(PARAM_IN_PREFIX)) {
    const name = (m[1] ?? m[2]) as string;
    if (!Object.hasOwn(place.group.params, name)) undeclared.push(name);
  }
  return { path: place.group.prefix + place.suffix, group: place.group, problems, undeclared };
}

/**
 * The permission an operation takes from its group. A group's is the read one, so a write that states
 * none is a start-up problem and never falls back to it (OpenAPI contract section 14.4).
 */
export function inheritPermission(
  method: string,
  path: string,
  own: Permission | undefined,
  group: GroupData,
): { readonly permission?: Permission; readonly problem?: string } {
  if (own !== undefined) return { permission: own };
  if (group.permission === undefined) return {};
  if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
    return {
      problem:
        `${method} ${path} is a write in a group with the permission ${group.permission}, ` +
        "and a write states its own: add auth: { context: true, permission } to it",
    };
  }
  return { permission: group.permission };
}

/** The `ANCHOR` tier (a platform operator): `{ tier: "ANCHOR" }` on the context or its principal. */
export function isPlatformOperator(ctx: Context | undefined): boolean {
  if (ctx === undefined) return false;
  const c = ctx as unknown as Record<string, unknown>;
  if (c["tier"] === "ANCHOR") return true;
  const p = ctx.principal as unknown as Record<string, unknown> | undefined;
  return p?.["tier"] === "ANCHOR";
}

export function isPlace(value: unknown): value is Place {
  return typeof value === "object" && value !== null && (value as { place?: unknown }).place === true;
}
