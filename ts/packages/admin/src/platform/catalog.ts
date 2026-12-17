import type { ApplicationCode, Logger, Permission } from "@seroni/core";
import { err, ok, serviceError } from "@seroni/core";
import { Arr, Bool, Dflt, Enum, Int32, Opt, Rec, Str, bind, operation } from "@seroni/openapi";
import type { Static } from "@seroni/schema";
import { adminPermission, adminSection } from "../section.ts";
import { pageOf, pageOfSchema } from "../wire.ts";
import type { AnswerReader } from "./answer.ts";
import {
  PLATFORM_ERRORS,
  callPlatform,
  checkApplication,
  opt,
  type AdminPlatformPort,
  type PlatformAdmin,
} from "./call.ts";

const Status = Enum(["CURRENT", "ARCHIVED"]);
const EventType = Rec("AdminEventType", {
  id: Str(),
  code: Str(),
  name: Str(),
  description: Opt(Str()),
  subdomain: Str(),
  aggregate: Str(),
  event: Str(),
  status: Status,
  versionCount: Int32(),
});
const EventTypeDetail = Rec("AdminEventTypeDetail", {
  eventType: EventType,
  versions: Arr(Rec("AdminSpecVersion", { version: Str(), status: Str(), schema: Opt(Str()) })),
});
const Role = Rec("AdminRole", {
  id: Str(),
  name: Str(),
  displayName: Str(),
  description: Opt(Str()),
  source: Str(),
  clientManaged: Bool(),
  permissionCount: Int32(),
});
const RoleDetail = Rec("AdminRoleDetail", { role: Role, permissions: Arr(Str()) });

/** Opens the event types section. */
export function eventTypesView(application: ApplicationCode): Permission {
  return adminPermission(application, "event-types", "view");
}
/** Opens the roles section. */
export function rolesView(application: ApplicationCode): Permission {
  return adminPermission(application, "roles", "view");
}

const readEventType = (a: AnswerReader) => ({
  id: a.str("id"),
  code: a.str("code"),
  name: a.str("name"),
  description: a.str("description"),
  application: a.str("application"),
  subdomain: a.str("subdomain"),
  aggregate: a.str("aggregate"),
  event: a.str("eventName"),
  status: a.str("status"),
  versions: a.list("specVersions", (v) => ({
    version: v.str("version"),
    status: v.str("status"),
    schema: v.jsonText("schema"),
  })),
});
type EventTypeInfo = ReturnType<typeof readEventType>;

const readRole = (a: AnswerReader) => ({
  id: a.str("id"),
  name: a.str("name"),
  application: a.str("applicationCode"),
  displayName: a.str("displayName"),
  description: a.str("description"),
  source: a.str("source"),
  clientManaged: a.bool("clientManaged"),
  permissions: a.strings("permissions"),
});
type RoleInfo = ReturnType<typeof readRole>;

function eventTypeOf(e: EventTypeInfo): Static<typeof EventType> {
  return {
    id: e.id,
    code: e.code,
    name: e.name,
    ...opt("description", e.description),
    subdomain: e.subdomain,
    aggregate: e.aggregate,
    event: e.event,
    status: sameText(e.status, "ARCHIVED") ? "ARCHIVED" : "CURRENT",
    versionCount: e.versions.length,
  };
}

function roleOf(r: RoleInfo): Static<typeof Role> {
  return {
    id: r.id,
    name: r.name,
    displayName: r.displayName,
    ...opt("description", r.description),
    source: r.source,
    clientManaged: r.clientManaged,
    permissionCount: r.permissions.length,
  };
}

function ownsRole(own: string, r: RoleInfo): boolean {
  const owner = r.application.trim() === "" ? r.name.split(":", 1)[0] : r.application;
  return owner === own && r.name.startsWith(`${own}:`);
}

function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function matches(q: string | undefined, ...fields: readonly string[]): boolean {
  if (q === undefined || q.trim() === "") return true;
  const needle = q.toLowerCase();
  return fields.some((f) => f.toLowerCase().includes(needle));
}

function byKey<T>(key: (item: T) => string): (a: T, b: T) => number {
  return (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

const paging = { q: Opt(Str()), limit: Dflt(Int32(), 50), after: Opt(Str()) };

/** The `event-types` section (admin contract section 11): the application's own, read-only. */
export function eventTypesAdmin(application: ApplicationCode): PlatformAdmin {
  const auth = { context: true, permission: eventTypesView(application) } as const;
  const noSuch = serviceError(404, "EVENT_TYPE_NOT_FOUND", "there is no such event type");
  const list = operation({
    id: "listAdminEventTypes",
    method: "GET",
    path: "/api/admin/event-types",
    summary: "The application's event types, as the platform holds them",
    tags: ["admin"],
    auth,
    query: { status: Opt(Status), subdomain: Opt(Str()), aggregate: Opt(Str()), ...paging },
    response: pageOfSchema(EventType),
    errors: PLATFORM_ERRORS,
  });
  const get = operation({
    id: "getAdminEventType",
    method: "GET",
    path: "/api/admin/event-types/{id}",
    summary: "One event type with its specification versions",
    tags: ["admin"],
    auth,
    params: { id: Str() },
    response: EventTypeDetail,
    errors: [
      { status: 404, code: "EVENT_TYPE_NOT_FOUND", message: "there is no such event type of this application" },
      ...PLATFORM_ERRORS,
    ],
  });
  return {
    section: adminSection({
      id: "event-types",
      title: "Event types",
      path: "/admin/event-types",
      permission: auth.permission,
      icon: "i-lucide-zap",
      description: "The event types this application publishes, as the platform holds them.",
      operations: [list, get],
    }),
    bind(platform: AdminPlatformPort, logger: Logger) {
      const same = checkApplication(application, platform);
      if (!same.ok) return same;
      const opts = { logger, module: "admin" };
      return ok([
        bind(
          list,
          async ({ query }) => {
            const { status, subdomain, aggregate } = query;
            const found = await callPlatform(platform, logger, {
              path: "/api/event-types",
              query: { application, subdomain, aggregate, status },
              classifyRejected: false,
              read: (a) => a.list("items", readEventType),
            });
            if (!found.ok) return found;
            // Filtered here too, so the answer is right whatever the platform does with the filters.
            const items = found.value
              .filter(
                (e) =>
                  e.application === application &&
                  (status === undefined || sameText(status, e.status)) &&
                  (subdomain === undefined || subdomain === e.subdomain) &&
                  (aggregate === undefined || aggregate === e.aggregate) &&
                  matches(query.q, e.code, e.name, e.description),
              )
              .map(eventTypeOf)
              .sort(byKey((e) => e.code));
            return ok(pageOf(items, (e) => e.code, query.after, query.limit));
          },
          opts,
        ),
        bind(
          get,
          async ({ params }) => {
            const found = await callPlatform(platform, logger, {
              path: "/api/event-types/{id}",
              pathParams: { id: params.id },
              classifyRejected: false,
              notFound: noSuch,
              read: readEventType,
            });
            if (!found.ok) return found;
            if (found.value.application !== application) return err(noSuch);
            return ok({
              eventType: eventTypeOf(found.value),
              versions: found.value.versions.map((v) => ({
                version: v.version,
                status: v.status,
                ...opt("schema", v.schema),
              })),
            });
          },
          opts,
        ),
      ]);
    },
  };
}

/** The `roles` section (admin contract section 11): the application's own, read-only. */
export function rolesAdmin(application: ApplicationCode): PlatformAdmin {
  const auth = { context: true, permission: rolesView(application) } as const;
  const noSuch = serviceError(404, "ROLE_NOT_FOUND", "there is no such role");
  const list = operation({
    id: "listAdminRoles",
    method: "GET",
    path: "/api/admin/roles",
    summary: "The application's roles, as the platform holds them",
    tags: ["admin"],
    auth,
    query: { source: Opt(Str()), ...paging },
    response: pageOfSchema(Role),
    errors: PLATFORM_ERRORS,
  });
  const get = operation({
    id: "getAdminRole",
    method: "GET",
    path: "/api/admin/roles/{name}",
    summary: "One role with its permissions",
    tags: ["admin"],
    auth,
    params: { name: Str() },
    response: RoleDetail,
    errors: [
      { status: 404, code: "ROLE_NOT_FOUND", message: "there is no such role of this application" },
      ...PLATFORM_ERRORS,
    ],
  });
  return {
    section: adminSection({
      id: "roles",
      title: "Roles",
      path: "/admin/roles",
      permission: auth.permission,
      icon: "i-lucide-key-round",
      description: "This application's roles and the permissions each grants.",
      operations: [list, get],
    }),
    bind(platform: AdminPlatformPort, logger: Logger) {
      const same = checkApplication(application, platform);
      if (!same.ok) return same;
      const opts = { logger, module: "admin" };
      return ok([
        bind(
          list,
          async ({ query }) => {
            const found = await callPlatform(platform, logger, {
              path: "/api/roles",
              classifyRejected: false,
              read: (a) => a.list("roles", readRole),
            });
            if (!found.ok) return found;
            const items = found.value
              .filter(
                (r) =>
                  ownsRole(application, r) &&
                  (query.source === undefined || sameText(query.source, r.source)) &&
                  matches(query.q, r.name, r.displayName, r.description),
              )
              .map(roleOf)
              .sort(byKey((r) => r.name));
            return ok(pageOf(items, (r) => r.name, query.after, query.limit));
          },
          opts,
        ),
        bind(
          get,
          async ({ params }) => {
            if (!params.name.startsWith(`${application}:`)) return err(noSuch);
            const found = await callPlatform(platform, logger, {
              path: "/api/roles/{name}",
              pathParams: { name: params.name },
              classifyRejected: false,
              notFound: noSuch,
              read: readRole,
            });
            if (!found.ok) return found;
            if (!ownsRole(application, found.value)) return err(noSuch);
            return ok({ role: roleOf(found.value), permissions: [...found.value.permissions].sort() });
          },
          opts,
        ),
      ]);
    },
  };
}
