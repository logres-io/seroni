import type { ApplicationCode, Context, Logger, Permission, Result, ServiceError, StartupError } from "@seroni/core";
import { hasPermission, ok } from "@seroni/core";
import { Arr, Check, Enum, Opt, Rec, Str, Text, bind, operation, reply, type BoundOperation } from "@seroni/openapi";
import {
  PlatformConfigAdmin as ConfigFacade,
  platformConfigPermissions,
  type PlatformConfigClient,
  type PlatformConfigItem,
} from "@seroni/logres";
import type { Static } from "@seroni/schema";
import { PLATFORM_ERRORS, checkApplication } from "./platform/call.ts";
import { adminPermission, adminSection, type AdminSection } from "./section.ts";

const ValueType = Enum(["PLAIN", "SECRET"]);
const Item = Rec("ConfigItem", {
  section: Str(),
  property: Str(),
  clientId: Opt(Str()),
  valueType: ValueType,
  value: Str(),
  description: Opt(Str()),
  updatedAt: Str(),
});
const List = Rec("ConfigList", { items: Arr(Item) });
const SetBody = Rec("SetBody", {
  value: Text({ notBlank: true, maxLength: 65_536 }),
  // a missing type is refused as Go's validate.OneOf refuses an enum's zero value
  valueType: Check(ValueType, { code: "NOT_ONE_OF", message: "must be one of: PLAIN, SECRET", valid: (v) => v !== "" }),
  description: Opt(Text({ maxLength: 500 })),
});
const Revealed = Rec("RevealedValue", {
  section: Str(),
  property: Str(),
  clientId: Opt(Str()),
  value: Str(),
  updatedAt: Str(),
});

/** Opens the section and lists; a secret shows as `***`. */
export function platformConfigView(application: ApplicationCode): Permission {
  return adminPermission(application, "platform-config", "view");
}
/** Adds, changes and deletes; it does not let the caller read a secret back. */
export function platformConfigManage(application: ApplicationCode): Permission {
  return adminPermission(application, "platform-config", "manage");
}
/** Reads a secret's plaintext. */
export function platformConfigReveal(application: ApplicationCode): Permission {
  return adminPermission(application, "platform-config", "reveal");
}
/** Names any client; without it a caller has only their own client's values and the global ones. */
export function platformConfigAllClients(application: ApplicationCode): Permission {
  return adminPermission(application, "platform-config", "all-clients");
}

export interface PlatformConfigAdmin {
  readonly section: AdminSection;
  /** Fails when the client is connected as another application than the section's. */
  bind(config: PlatformConfigClient, logger: Logger): Result<readonly BoundOperation[], StartupError>;
}

function itemOf(i: PlatformConfigItem): Static<typeof Item> {
  return {
    section: i.section,
    property: i.property,
    ...(i.clientId !== undefined ? { clientId: i.clientId } : {}),
    valueType: i.valueType,
    value: i.value,
    ...(i.description !== undefined ? { description: i.description } : {}),
    updatedAt: i.updatedAt ?? "",
  };
}

/** The `platform-config` section (platform config contract section 4). */
export function platformConfigAdmin(application: ApplicationCode): PlatformConfigAdmin {
  const gate = (permission: Permission) => ({ context: true, permission }) as const;
  const view = gate(platformConfigView(application));
  const manage = gate(platformConfigManage(application));
  const tags = ["admin"];
  const params = { section: Str(), property: Str() };
  const client = { clientId: Opt(Str()) };
  const badName = { status: 400, code: "INVALID_NAME", message: "the section or property is not a valid name" };
  const badClient = { status: 403, code: "CLIENT_FORBIDDEN", message: "the caller may not name that client" };

  const list = operation({
    id: "listAdminPlatformConfig",
    method: "GET",
    path: "/api/admin/platform-config",
    summary: "The application's platform configuration; secrets show as ***",
    tags,
    auth: view,
    query: { section: Opt(Str()), ...client },
    response: List,
    errors: [
      { status: 400, code: "INVALID_NAME", message: "the section is not a valid name" },
      badClient,
      ...PLATFORM_ERRORS,
    ],
  });
  const set = operation({
    id: "setAdminPlatformConfig",
    method: "PUT",
    path: "/api/admin/platform-config/{section}/{property}",
    summary: "Add or change a property; a secret's value is never returned",
    tags,
    auth: manage,
    params,
    query: client,
    body: SetBody,
    response: Item,
    errors: [badName, badClient, ...PLATFORM_ERRORS],
  });
  const remove = operation({
    id: "deleteAdminPlatformConfig",
    method: "DELETE",
    path: "/api/admin/platform-config/{section}/{property}",
    summary: "Delete a property; deleting one that is not there is not an error",
    tags,
    auth: manage,
    params,
    query: client,
    errors: [badName, badClient, ...PLATFORM_ERRORS],
  });
  const reveal = operation({
    id: "revealAdminPlatformConfig",
    method: "POST",
    path: "/api/admin/platform-config/{section}/{property}/reveal",
    summary: "Read a secret's plaintext; the platform records it",
    tags,
    auth: gate(platformConfigReveal(application)),
    params,
    query: client,
    response: Revealed,
    errors: [
      badName,
      { status: 400, code: "NOT_A_SECRET", message: "the property is plain: read it from the list" },
      badClient,
      { status: 404, code: "CONFIG_NOT_FOUND", message: "there is no such property" },
      ...PLATFORM_ERRORS,
    ],
  });

  const names = Object.values(platformConfigPermissions(application)) as readonly Permission[];
  // The facade compares permissions more loosely than the framework, so it is given only what the
  // framework's own rule says the caller holds.
  const callerOf = (ctx: Context) => ({
    ...(ctx.principal !== undefined ? { principalId: ctx.principal.id } : {}),
    client: ctx.client,
    permissions: names.filter((p) => hasPermission(ctx, p)),
  });
  const blankless = (text: string | undefined): { readonly clientId?: string } =>
    text === undefined || text.trim() === "" ? {} : { clientId: text };

  return {
    section: adminSection({
      id: "platform-config",
      title: "Platform config",
      path: "/admin/platform-config",
      permission: view.permission,
      icon: "i-lucide-key-round",
      description: "The configuration and secrets this application keeps on the platform.",
      operations: [list, set, remove, reveal],
    }),
    bind(config: PlatformConfigClient, logger: Logger): Result<readonly BoundOperation[], StartupError> {
      const same = checkApplication(application, config.platform);
      if (!same.ok) return same;
      const facade = new ConfigFacade({ config, logger });
      const opts = { logger, module: "admin" };
      return ok([
        bind(
          list,
          async ({ ctx, query }) => {
            const found = await facade.list(callerOf(ctx), {
              ...(query.section !== undefined && query.section.trim() !== "" ? { section: query.section } : {}),
              ...blankless(query.clientId),
            });
            return found.ok ? ok({ items: found.value.items.map(itemOf) }) : found;
          },
          opts,
        ),
        bind(
          set,
          async ({ ctx, params: p, query, body }): Promise<Result<Static<typeof Item>, ServiceError>> => {
            const stored = await facade.set(callerOf(ctx), {
              section: p.section,
              property: p.property,
              ...blankless(query.clientId),
              value: body.value,
              valueType: body.valueType,
              ...(body.description !== undefined && body.description.trim() !== ""
                ? { description: body.description }
                : {}),
            });
            return stored.ok ? ok(itemOf(stored.value)) : stored;
          },
          opts,
        ),
        bind(
          remove,
          ({ ctx, params: p, query }) => facade.delete(callerOf(ctx), { ...p, ...blankless(query.clientId) }),
          opts,
        ),
        bind(
          reveal,
          async ({ ctx, params: p, query }) => {
            const found = await facade.reveal(callerOf(ctx), { ...p, ...blankless(query.clientId) });
            if (!found.ok) return found;
            const { item } = found.value;
            return ok(reply({ ...item, updatedAt: item.updatedAt ?? "" }, { "Cache-Control": "no-store" }));
          },
          opts,
        ),
      ]);
    },
  };
}
