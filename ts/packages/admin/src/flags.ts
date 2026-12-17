import type { ApplicationCode, Logger, Permission, Result, ServiceError } from "@seroni/core";
import { ok } from "@seroni/core";
import {
  FlagsAdminService,
  adminManageClientPermission,
  adminManagePermission,
  adminSectionMetadata,
  adminViewPermission,
  type Flags,
} from "@seroni/flags";
import {
  Arr,
  Bool,
  DateTime,
  Int,
  Int32,
  Json,
  MapOf,
  Opt,
  Rec,
  Str,
  Text,
  bind,
  isPlatformOperator,
  operation,
  type BoundOperation,
} from "@seroni/openapi";
import type { DecodeContext, OptSchema, SchemaBase } from "@seroni/schema";
import { adminSection, type AdminSection } from "./section.ts";
import { internal } from "./wire.ts";

type FlagValue = boolean | string;

const flagValue = (v: unknown, path: string, cx: DecodeContext): unknown =>
  typeof v === "boolean" || typeof v === "string" ? v : cx.wrongAfterReading(path, v);

/**
 * A boolean or a string, as Go's FlagValue: absent or null is no value (null), another type is
 * INVALID_JSON. The document writes `{}`: the emitter has no union of scalars.
 */
const Value = (): SchemaBase<FlagValue | null> => {
  const json = Json();
  return {
    kind: json.kind,
    toJsonSchema: json.toJsonSchema,
    decode: (v: unknown, path: string, cx: DecodeContext): unknown => (v === undefined ? null : flagValue(v, path, cx)),
  };
};

/** An optional FlagValue: absent or null is no member. */
const OptValue = (): OptSchema<SchemaBase<FlagValue>> => {
  const json = Json();
  return Opt({ kind: json.kind, toJsonSchema: json.toJsonSchema, decode: flagValue });
};

const Rule = Rec("AdminFlagRule", {
  id: Str(),
  clauses: Arr(Rec("AdminFlagClause", { attribute: Str(), op: Str(), values: Arr(Str()) })),
  rollout: Opt(Rec("AdminFlagRollout", { percent: Int32(), bucketBy: Opt(Str()) })),
  value: Value(),
});
const ClientOverride = Rec("AdminFlagClientOverride", {
  clientId: Str(),
  clientIdentifier: Opt(Str()),
  locked: Bool(),
  value: OptValue(),
  subRules: Opt(Arr(Rule)),
});
const Flag = Rec("AdminFlag", {
  key: Str(),
  valueType: Str(),
  allowedValues: Opt(Arr(Str())),
  codeDefault: Value(),
  description: Opt(Str()),
  lifecycle: Str(),
  governance: Str(),
  exposeToClient: Bool(),
  reviewAfter: Opt(Str()),
  inCode: Bool(),
  killed: Bool(),
  defaultOverride: OptValue(),
  rules: Opt(Arr(Rule)),
  clientOverrides: Arr(ClientOverride),
  version: Int(),
  updatedAt: DateTime(),
});
const FlagList = Rec("AdminFlagList", { items: Arr(Flag) });
const UpdateBody = Rec("AdminFlagUpdateBody", {
  killed: Opt(Bool()),
  defaultOverride: OptValue(),
  setDefault: Opt(Bool()),
  clearDefault: Opt(Bool()),
  rules: Opt(Arr(Rule)),
  setRules: Opt(Bool()),
});
const OverrideBody = Rec("AdminFlagClientOverrideBody", {
  value: OptValue(),
  setValue: Opt(Bool()),
  clearValue: Opt(Bool()),
  subRules: Opt(Arr(Rule)),
  setSubRules: Opt(Bool()),
  locked: Opt(Bool()),
});
const SimulateBody = Rec("AdminFlagSimulateBody", {
  client: Text({ notBlank: true, maxLength: 100 }),
  principal: Opt(Str()),
  principalKind: Opt(Str()),
  tier: Opt(Str()),
  roles: Opt(Arr(Str())),
  attrs: Opt(MapOf(Str())),
});
const SimulateResult = Rec("AdminFlagSimulateResult", {
  key: Str(),
  value: Value(),
  reason: Str(),
  ruleId: Opt(Str()),
});

const NOT_FOUND = { status: 404, code: "FLAG_NOT_FOUND", message: "no feature flag has this key" };
const LOCKED = { status: 403, code: "FLAG_LOCKED", message: "this client override is locked by an operator" };
const CLIENT = { status: 403, code: "CLIENT_FORBIDDEN", message: "caller may not edit another client's override" };

export function flagsView(application: ApplicationCode): Permission {
  return adminViewPermission(application);
}
/** Set and delete the override of the caller's own client on a client-managed flag. */
export function flagsManageClient(application: ApplicationCode): Permission {
  return adminManageClientPermission(application);
}
/** Everything else, for platform operators only. */
export function flagsManage(application: ApplicationCode): Permission {
  return adminManagePermission(application);
}

export interface FlagsAdminOptions {
  /** The whole section is for platform operators only: needed when the admin area is. */
  readonly operatorsOnly?: boolean;
}

export interface FlagsAdmin {
  readonly section: AdminSection;
  bind(flags: Flags, logger: Logger): readonly BoundOperation[];
}

/** The `flags` section (flags contract section 7). */
export function flagsAdmin(application: ApplicationCode, options: FlagsAdminOptions = {}): FlagsAdmin {
  const operators = options.operatorsOnly === true;
  const meta = adminSectionMetadata(application, { operatorsOnly: operators });
  const manage = { context: true, permission: meta.managePermission, operatorsOnly: true } as const;
  const gate = (permission: Permission) =>
    operators
      ? ({ context: true, permission, operatorsOnly: true } as const)
      : ({ context: true, permission } as const);
  const view = gate(meta.viewPermission);
  const override = operators ? manage : gate(meta.manageClientPermission);
  const tags = ["admin"];
  const key = { key: Str() };
  const keyAndClient = { key: Str(), clientId: Str() };
  const overrideErrors = (message: string) => [
    NOT_FOUND,
    { status: 403, code: "FLAG_OPERATORS_ONLY", message },
    LOCKED,
    CLIENT,
  ];

  const list = operation({
    id: "listAdminFlags",
    method: "GET",
    path: "/api/admin/flags",
    summary: "List feature flags visible to the caller",
    tags,
    auth: view,
    response: FlagList,
  });
  const get = operation({
    id: "getAdminFlag",
    method: "GET",
    path: "/api/admin/flags/{key}",
    summary: "Read one feature flag and its visible client overrides",
    tags,
    auth: view,
    params: key,
    response: Flag,
    errors: [NOT_FOUND],
  });
  const update = operation({
    id: "updateAdminFlag",
    method: "PATCH",
    path: "/api/admin/flags/{key}",
    summary: "Update master kill switch, global default, or targeting rules",
    tags,
    auth: manage,
    params: key,
    body: UpdateBody,
    response: Flag,
    errors: [NOT_FOUND],
  });
  const setOverride = operation({
    id: "setAdminFlagClientOverride",
    method: "PUT",
    path: "/api/admin/flags/{key}/clients/{clientId}",
    summary: "Set or update a client override on a feature flag",
    tags,
    auth: override,
    params: keyAndClient,
    body: OverrideBody,
    response: Flag,
    errors: overrideErrors("only platform operators may change this flag or lock"),
  });
  const deleteOverride = operation({
    id: "deleteAdminFlagClientOverride",
    method: "DELETE",
    path: "/api/admin/flags/{key}/clients/{clientId}",
    summary: "Remove a client override on a feature flag",
    tags,
    auth: override,
    params: keyAndClient,
    response: Flag,
    errors: overrideErrors("only platform operators may change this flag"),
  });
  const simulate = operation({
    id: "simulateAdminFlag",
    method: "POST",
    path: "/api/admin/flags/{key}/simulate",
    summary: "Simulate evaluating a feature flag for a sample context",
    tags,
    auth: manage,
    params: key,
    body: SimulateBody,
    response: SimulateResult,
    errors: [NOT_FOUND],
  });
  const deleteOrphan = operation({
    id: "deleteAdminOrphanFlag",
    method: "DELETE",
    path: "/api/admin/flags/{key}",
    summary: "Delete an orphaned flag no longer declared in code",
    tags,
    auth: manage,
    params: key,
    errors: [NOT_FOUND],
  });

  return {
    section: adminSection({
      id: meta.id,
      title: meta.title,
      path: meta.path,
      permission: meta.viewPermission,
      icon: meta.icon,
      description: meta.description,
      operatorsOnly: operators,
      operations: [list, get, update, setOverride, deleteOverride, simulate, deleteOrphan],
    }),
    bind(flags: Flags, logger: Logger): readonly BoundOperation[] {
      // The service's own default decides by the caller's client, not by the tier.
      const service = new FlagsAdminService(flags, { application, isPlatformOperator });
      const opts = { logger, module: "admin" };
      const answer = <T>(op: string, r: Result<T, ServiceError>): Result<T, ServiceError> =>
        r.ok || r.error.httpStatus < 500 || r.error.httpStatus === 501
          ? r
          : internal(logger, op, r.error.code, r.error.message);
      return [
        bind(
          list,
          async ({ ctx }) => {
            const items = answer(list.id, await service.list(ctx));
            return items.ok ? ok({ items: items.value }) : items;
          },
          opts,
        ),
        bind(get, async ({ ctx, params }) => answer(get.id, await service.get(ctx, params.key)), opts),
        bind(
          update,
          async ({ ctx, params, body }) => answer(update.id, await service.update(ctx, params.key, body)),
          opts,
        ),
        bind(
          setOverride,
          async ({ ctx, params, body }) =>
            answer(setOverride.id, await service.setClientOverride(ctx, params.key, params.clientId, body)),
          opts,
        ),
        bind(
          deleteOverride,
          async ({ ctx, params }) =>
            answer(deleteOverride.id, await service.deleteClientOverride(ctx, params.key, params.clientId)),
          opts,
        ),
        bind(
          simulate,
          ({ ctx, params, body }) => answer(simulate.id, service.simulate(ctx, params.key, body)),
          opts,
        ),
        bind(
          deleteOrphan,
          async ({ ctx, params }) => answer(deleteOrphan.id, await service.deleteOrphan(ctx, params.key)),
          opts,
        ),
      ];
    },
  };
}
