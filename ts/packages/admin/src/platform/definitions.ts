import type { StartupProblem } from "@seroni/core";
import { permissionMatches } from "@seroni/core";
import type { DefinitionsCatalog, PermissionDef, RoleDef } from "@seroni/logres";
import type { Admin } from "../registry.ts";
import { consoleView } from "../section.ts";

export interface AdminDefinitionsOptions {
  /** The name of the suggested role; `admin` when not given. */
  readonly roleName?: string;
  readonly roleDisplayName?: string;
  /** Defines the permissions but adds no role: the application grants them with a role of its own. */
  readonly withoutRole?: boolean;
  /** What the application declares itself: a role of the suggested name there is kept as it is. */
  readonly declared?: Pick<DefinitionsCatalog, "permissions" | "roles">;
  /** The application's permission mapping, run for one role at a time when looking for who can open the area. */
  readonly permissionMapper?: (roles: readonly string[]) => readonly string[];
}

export interface AdminDefinitions {
  readonly permissions: readonly PermissionDef[];
  readonly roles: readonly RoleDef[];
  readonly problems: readonly StartupProblem[];
  /** Worth a warning in the log, not a reason to stop. */
  readonly warnings: readonly string[];
}

/**
 * What the admin sections need on the platform (admin contract section 11): every permission they
 * require and one role that grants them all, to add to the application's definitions. The role lists
 * the permissions one by one because the sync accepts no wildcard in a role.
 */
export function adminDefinitions(admin: Admin, options: AdminDefinitionsOptions = {}): AdminDefinitions {
  const problems: StartupProblem[] = [];
  const warnings: string[] = [];
  const withoutRole = options.withoutRole === true;
  if (withoutRole && (options.roleName !== undefined || options.roleDisplayName !== undefined)) {
    problems.push({
      module: "admin",
      key: "adminDefinitions",
      message: "withoutRole adds no role, so roleName and roleDisplayName have no effect; use one or the other",
    });
  }
  const name = options.roleName ?? "admin";
  const prefix = `${admin.application}:`;
  const declaredRoles = options.declared?.roles ?? [];
  const short = (role: string): string => (role.startsWith(prefix) ? role.slice(prefix.length) : role);
  if (!withoutRole && declaredRoles.some((r) => short(r.name) === name)) {
    return { permissions: [], roles: [], problems, warnings };
  }

  const titles = new Map(admin.sections.map((s) => [s.id, s.title]));
  const known = new Set((options.declared?.permissions ?? []).map((p) => p.code));
  const codes = admin.permissions();
  const permissions = codes
    .filter((code) => !known.has(code))
    .map((code) => ({ code, description: describe(code, titles) }));

  if (withoutRole) {
    const view = consoleView(admin.application);
    const opens = declaredRoles.some((r) =>
      [...r.permissions, ...(options.permissionMapper?.([`${prefix}${short(r.name)}`]) ?? [])].some((held) =>
        permissionMatches(held, view),
      ),
    );
    if (!opens) {
      warnings.push(
        `withoutRole is set and no declared role grants '${view}', so nobody can open the admin area unless the application's permission mapping gives that permission to a role declared elsewhere (for example a platform role)`,
      );
    }
    return { permissions, roles: [], problems, warnings };
  }
  return {
    permissions,
    roles: [
      {
        name,
        displayName: options.roleDisplayName ?? displayName(name),
        description: "Opens the application's admin area and every section of it.",
        permissions: codes,
      },
    ],
    problems,
    warnings,
  };
}

function displayName(role: string): string {
  if (role === "admin") return "Administrator";
  const text = role.replaceAll("-", " ");
  return text.slice(0, 1).toUpperCase() + text.slice(1);
}

function describe(code: string, titles: ReadonlyMap<string, string>): string {
  const [, , section = "", action = ""] = code.split(":");
  if (section === "console") return "Open the admin area";
  const title = (titles.get(section) ?? section).toLowerCase();
  const verb = action === "view" ? "View" : action === "manage" ? "Manage" : action;
  return `${verb} ${title} in the admin area`;
}
