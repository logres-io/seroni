import type { ApplicationCode, Logger, Permission } from "@seroni/core";
import { err, ok, serviceError } from "@seroni/core";
import { Arr, Bool, Dflt, Enum, Int32, Opt, Rec, Str, Text, bind, operation, reply } from "@seroni/openapi";
import type { Static } from "@seroni/schema";
import { adminPermission, adminSection } from "../section.ts";
import { clampLimit, pageOfSchema } from "../wire.ts";
import type { AnswerReader } from "./answer.ts";
import {
  INVALID_CURSOR,
  PLATFORM_ERRORS,
  callPlatform,
  checkApplication,
  cursorOf,
  opt,
  pathId,
  type AdminPlatformPort,
  type PlatformAdmin,
} from "./call.ts";

const InvitationStatus = Enum(["PENDING", "EXPIRED"]);
const User = Rec("AdminUser", {
  id: Str(),
  email: Str(),
  name: Str(),
  active: Bool(),
  clientId: Str(),
  idpType: Str(),
  roles: Arr(Str()),
  invitation: Opt(Str()),
  lastLoginAt: Opt(Str()),
  createdAt: Str(),
});
const Invitation = Rec("AdminInvitation", {
  userId: Str(),
  email: Str(),
  name: Str(),
  clientId: Str(),
  roles: Arr(Str()),
  status: InvitationStatus,
  createdAt: Str(),
  expiresAt: Opt(Str()),
});
const InviteBody = Rec("InviteBody", {
  email: Text({ notBlank: true, maxLength: 254, pattern: "[^@\\s]+@[^@\\s]+\\.[^@\\s]+" }),
  name: Text({ notBlank: true, maxLength: 200 }),
  clientId: Text({ notBlank: true, maxLength: 100 }),
  roles: Arr(Text({ notBlank: true, maxLength: 100 }), { minItems: 1, maxItems: 50 }),
  sendInvitation: Opt(Bool()),
  returnInviteLink: Opt(Bool()),
});
const InviteResult = Rec("InviteResult", { id: Str(), invitationSent: Bool(), inviteLink: Opt(Str()) });
const ResendBody = Rec("ResendBody", { returnInviteLink: Opt(Bool()) });
const ResendResult = Rec("ResendResult", { expiresAt: Opt(Str()), inviteLink: Opt(Str()) });

/** Opens the users section: users and invitations. */
export function usersView(application: ApplicationCode): Permission {
  return adminPermission(application, "users", "view");
}
export function usersInvite(application: ApplicationCode): Permission {
  return adminPermission(application, "users", "invite");
}
export function usersResend(application: ApplicationCode): Permission {
  return adminPermission(application, "users", "resend");
}
export function usersRevoke(application: ApplicationCode): Permission {
  return adminPermission(application, "users", "revoke");
}

const readUser = (a: AnswerReader) => ({
  id: a.str("id"),
  email: a.str("email"),
  name: a.str("name"),
  active: a.bool("active"),
  clientId: a.str("clientId"),
  idpType: a.str("idpType"),
  roles: a.strings("roles"),
  invitation: a.str("invitation"),
  lastLoginAt: a.str("lastLoginAt"),
  createdAt: a.str("createdAt"),
});
const readInvitation = (a: AnswerReader) => ({
  userId: a.str("userId"),
  email: a.str("email"),
  name: a.str("name"),
  clientId: a.str("clientId"),
  roles: a.strings("roles"),
  status: a.str("status"),
  createdAt: a.str("createdAt"),
  expiresAt: a.str("expiresAt"),
});

/** The next platform page number as text, absent on the last page. */
function next(page: number, size: number, total: number): { readonly nextCursor?: string } {
  return (page + 1) * size < total ? { nextCursor: String(page + 1) } : {};
}

const NO_STORE = { "Cache-Control": "no-store" };
const APPLICATION = "/api/applications/{app}";
const INVITATION_NOT_FOUND = {
  status: 404,
  code: "INVITATION_NOT_FOUND",
  message: "there is no such invitation of this application",
} as const;

/**
 * The `users` section (admin contract section 12.1): the people who hold the application's roles and
 * their invitations. An invitation link is a credential: it is in an answer only when the caller
 * asked for it, that answer is not cached, and no log or list holds it.
 */
export function usersAdmin(application: ApplicationCode): PlatformAdmin {
  const gate = (permission: Permission) => ({ context: true, permission }) as const;
  const view = gate(usersView(application));
  const tags = ["admin"];
  const id = { id: Str() };

  const listUsers = operation({
    id: "listAdminUsers",
    method: "GET",
    path: "/api/admin/users",
    summary: "The users who hold this application's roles",
    tags,
    auth: view,
    query: {
      q: Opt(Str()),
      active: Opt(Bool()),
      clientId: Opt(Str()),
      roles: Opt(Str()),
      limit: Dflt(Int32(), 50),
      after: Opt(Str()),
    },
    response: pageOfSchema(User),
    errors: [INVALID_CURSOR, ...PLATFORM_ERRORS],
  });
  const getUser = operation({
    id: "getAdminUser",
    method: "GET",
    path: "/api/admin/users/{id}",
    summary: "One user of this application",
    tags,
    auth: view,
    params: id,
    response: User,
    errors: [
      { status: 404, code: "USER_NOT_FOUND", message: "there is no such user of this application" },
      ...PLATFORM_ERRORS,
    ],
  });
  const invite = operation({
    id: "inviteAdminUser",
    method: "POST",
    path: "/api/admin/users",
    summary: "Invite a user into this application with its roles",
    tags,
    auth: gate(usersInvite(application)),
    body: InviteBody,
    status: 201,
    response: InviteResult,
    errors: [
      { status: 400, code: "ROLES_REQUIRED", message: "give at least one of the application's roles" },
      { status: 400, code: "UNKNOWN_ROLE", message: "a role is not a role of this application" },
      { status: 403, code: "ROLE_APP_FORBIDDEN", message: "a role belongs to another application" },
      { status: 403, code: "CLIENT_NOT_AVAILABLE", message: "the client is not available to this application" },
      { status: 409, code: "EMAIL_EXISTS", message: "a user with this email already exists" },
      ...PLATFORM_ERRORS,
    ],
  });
  const listInvitations = operation({
    id: "listAdminInvitations",
    method: "GET",
    path: "/api/admin/invitations",
    summary: "The invitations that have not been accepted",
    tags,
    auth: view,
    query: { status: Opt(InvitationStatus), limit: Dflt(Int32(), 50), after: Opt(Str()) },
    response: pageOfSchema(Invitation),
    errors: [INVALID_CURSOR, ...PLATFORM_ERRORS],
  });
  const resend = operation({
    id: "resendAdminInvitation",
    method: "POST",
    path: "/api/admin/invitations/{id}/resend",
    summary: "Send an invitation again; the earlier link stops working",
    tags,
    auth: gate(usersResend(application)),
    params: id,
    body: ResendBody,
    response: ResendResult,
    errors: [
      INVITATION_NOT_FOUND,
      { status: 400, code: "INVITATION_DELIVERY_REQUIRED", message: "the invitation has nowhere to go" },
      { status: 502, code: "INVITE_DELIVERY_FAILED", message: "the invitation could not be delivered; try again" },
      ...PLATFORM_ERRORS,
    ],
  });
  const revoke = operation({
    id: "revokeAdminInvitation",
    method: "DELETE",
    path: "/api/admin/invitations/{id}",
    summary: "Revoke an invitation: the user is deactivated and the links stop working",
    tags,
    auth: gate(usersRevoke(application)),
    params: id,
    errors: [INVITATION_NOT_FOUND, ...PLATFORM_ERRORS],
  });

  const own = `${application}:`;
  const ownRoles = (roles: readonly string[]): string[] => roles.filter((r) => r.startsWith(own));
  // A name without a colon is a short one the platform resolves inside the application.
  const mayGrant = (role: string): boolean => !role.includes(":") || role.startsWith(own);
  const userOf = (u: ReturnType<typeof readUser>): Static<typeof User> => ({
    id: u.id,
    email: u.email,
    name: u.name,
    active: u.active,
    clientId: u.clientId,
    idpType: u.idpType,
    roles: ownRoles(u.roles),
    ...opt("invitation", u.invitation),
    ...opt("lastLoginAt", u.lastLoginAt),
    createdAt: u.createdAt,
  });

  return {
    section: adminSection({
      id: "users",
      title: "Users",
      path: "/admin/users",
      permission: view.permission,
      icon: "i-lucide-users",
      description: "The people who hold this application's roles, and their invitations.",
      operations: [listUsers, getUser, invite, listInvitations, resend, revoke],
    }),
    bind(platform: AdminPlatformPort, logger: Logger) {
      const same = checkApplication(application, platform);
      if (!same.ok) return same;
      const opts = { logger, module: "admin" };
      const app = { app: application };
      const noUser = serviceError(404, "USER_NOT_FOUND", "there is no such user");
      const noInvitation = serviceError(404, "INVITATION_NOT_FOUND", "there is no such invitation");
      return ok([
        bind(
          listUsers,
          async ({ query }) => {
            const limit = clampLimit(query.limit);
            const page = cursorOf(query.after);
            if (!page.ok) return page;
            const wanted = (query.roles ?? "")
              .split(",")
              .map((r) => r.trim())
              .filter((r) => r !== "");
            const roles = wanted.filter(mayGrant);
            // Only the application's own roles can narrow its list; a foreign name matches nothing.
            if (wanted.length > 0 && roles.length === 0) return ok({ items: [] });
            const found = await callPlatform(platform, logger, {
              path: `${APPLICATION}/users`,
              pathParams: app,
              query: {
                q: query.q,
                active: query.active === undefined ? undefined : String(query.active),
                clientId: query.clientId,
                roles: roles.join(","),
                page: String(page.value),
                pageSize: String(limit),
              },
              read: (a) => ({ users: a.list("users", readUser), total: a.int("total") }),
            });
            if (!found.ok) return found;
            return ok({ items: found.value.users.map(userOf), ...next(page.value, limit, found.value.total) });
          },
          opts,
        ),
        bind(
          getUser,
          async ({ params }) => {
            const userId = pathId(params.id, noUser);
            if (!userId.ok) return userId;
            const found = await callPlatform(platform, logger, {
              path: `${APPLICATION}/users/{id}`,
              pathParams: { ...app, id: userId.value },
              notFound: noUser,
              read: readUser,
            });
            return found.ok ? ok(userOf(found.value)) : found;
          },
          opts,
        ),
        bind(
          invite,
          async ({ body }) => {
            if (!body.roles.every(mayGrant)) {
              return err(
                serviceError(
                  403,
                  "ROLE_APP_FORBIDDEN",
                  "a role belongs to another application: roles must be this application's",
                ),
              );
            }
            const link = body.returnInviteLink === true;
            const made = await callPlatform(platform, logger, {
              method: "POST",
              path: `${APPLICATION}/users`,
              pathParams: app,
              json: {
                email: body.email.trim(),
                name: body.name.trim(),
                clientId: body.clientId.trim(),
                roles: body.roles,
                sendInvitation: body.sendInvitation ?? true,
                returnInviteLink: link,
              },
              read: (a) => ({ id: a.str("id"), sent: a.bool("invitationSent"), link: a.str("inviteLink") }),
            });
            if (!made.ok) return made;
            return ok(
              reply(
                {
                  id: made.value.id,
                  invitationSent: made.value.sent,
                  ...(link ? opt("inviteLink", made.value.link) : {}),
                },
                NO_STORE,
              ),
            );
          },
          opts,
        ),
        bind(
          listInvitations,
          async ({ query }) => {
            const limit = clampLimit(query.limit);
            const page = cursorOf(query.after);
            if (!page.ok) return page;
            const found = await callPlatform(platform, logger, {
              path: `${APPLICATION}/invitations`,
              pathParams: app,
              query: { status: query.status, page: String(page.value), pageSize: String(limit) },
              read: (a) => ({ invitations: a.list("invitations", readInvitation), total: a.int("total") }),
            });
            if (!found.ok) return found;
            return ok({
              items: found.value.invitations.map((i) => ({
                userId: i.userId,
                email: i.email,
                name: i.name,
                clientId: i.clientId,
                roles: ownRoles(i.roles),
                status: i.status === "EXPIRED" ? ("EXPIRED" as const) : ("PENDING" as const),
                createdAt: i.createdAt,
                ...opt("expiresAt", i.expiresAt),
              })),
              ...next(page.value, limit, found.value.total),
            });
          },
          opts,
        ),
        bind(
          resend,
          async ({ params, body }) => {
            const userId = pathId(params.id, noInvitation);
            if (!userId.ok) return userId;
            const link = body.returnInviteLink === true;
            const sent = await callPlatform(platform, logger, {
              method: "POST",
              path: `${APPLICATION}/invitations/{id}/resend`,
              pathParams: { ...app, id: userId.value },
              json: { sendInvitation: !link, returnInviteLink: link },
              notFound: noInvitation,
              read: (a) => ({ expiresAt: a.str("expiresAt"), link: a.str("inviteLink") }),
            });
            if (!sent.ok) return sent;
            return ok(
              reply(
                {
                  ...opt("expiresAt", sent.value.expiresAt),
                  ...(link ? opt("inviteLink", sent.value.link) : {}),
                },
                NO_STORE,
              ),
            );
          },
          opts,
        ),
        bind(
          revoke,
          async ({ params }) => {
            const userId = pathId(params.id, noInvitation);
            if (!userId.ok) return userId;
            return callPlatform(platform, logger, {
              method: "DELETE",
              path: `${APPLICATION}/invitations/{id}`,
              pathParams: { ...app, id: userId.value },
              notFound: noInvitation,
              read: () => undefined,
            });
          },
          opts,
        ),
      ]);
    },
  };
}
