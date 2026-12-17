import type { ApplicationCode, Boot, Context, Permission, Result, StartupError } from "@seroni/core";
import { err, hasPermission, ok, permissionMatches, startupError } from "@seroni/core";
import { bind, emitDocument, isPlatformOperator, operation, type BoundOperation, type OperationData } from "@seroni/openapi";
import { configAdmin, type ConfigSectionOptions } from "./config.ts";
import { adminSection, consoleView, sectionProblems, type AdminSection } from "./section.ts";
import { AdminAbout, AdminNavigation, checksOf, startedAtOf } from "./wire.ts";

export interface AdminOptions {
  readonly application: ApplicationCode;
  /** The sections in navigation order, after the framework's own `about`. */
  readonly sections?: readonly AdminSection[];
  /** Adds the `config` section (the application's settings); `true` for the defaults. */
  readonly config?: boolean | ConfigSectionOptions;
  /** The whole area is for platform operators only: every section of it must be too. */
  readonly operatorsOnly?: boolean;
  /** The framework version the about operation reports; left out when not given. */
  readonly framework?: string;
}

/** The sections the caller may use, in registration order. */
export function visibleTo(sections: readonly AdminSection[], ctx: Context): readonly AdminSection[] {
  const operator = isPlatformOperator(ctx);
  return sections.filter((s) => hasPermission(ctx, s.permission as Permission) && (!s.operatorsOnly || operator));
}

function sortedPermissions(names: ReadonlySet<string>): readonly Permission[] {
  return [...names].sort().map((n) => n as Permission);
}

/** Every permission the sections and their operations need, sorted: what a synced admin role grants. */
export function sectionPermissions(sections: readonly AdminSection[]): readonly Permission[] {
  const names = new Set<string>();
  for (const s of sections) {
    if (s.permission.trim() !== "") names.add(s.permission);
    for (const op of s.operations) if (op.permission !== undefined) names.add(op.permission);
  }
  return sortedPermissions(names);
}

/** The permissions that only a platform operator may use: no client-managed role may grant one. */
export function operatorsOnlyPermissions(sections: readonly AdminSection[]): readonly Permission[] {
  const names = new Set<string>();
  for (const s of sections) {
    if (s.operatorsOnly && s.permission.trim() !== "") names.add(s.permission);
    for (const op of s.operations) {
      if ((s.operatorsOnly || op.operatorsOnly) && op.permission !== undefined) names.add(op.permission);
    }
  }
  return sortedPermissions(names);
}

/** The operators-only permissions that the given permissions grant, wildcards included. */
export function operatorsOnlyConflicts(
  sections: readonly AdminSection[],
  held: readonly string[],
): readonly Permission[] {
  return operatorsOnlyPermissions(sections).filter((p) => held.some((h) => permissionMatches(h, p)));
}

/** Everything wrong with the sections together (admin contract section 2), section by section first. */
export function adminProblems(sections: readonly AdminSection[], application: ApplicationCode): readonly string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const s of sections) {
    for (const p of sectionProblems(s)) out.push(`admin section '${s.id}': ${p}`);
    if (ids.has(s.id)) out.push(`admin section id '${s.id}' is registered twice`);
    ids.add(s.id);
    if (paths.has(s.path)) out.push(`admin path '${s.path}' is used by two sections`);
    paths.add(s.path);
  }
  for (const p of sectionPermissions(sections)) {
    if (!p.startsWith(`${application}:`)) {
      out.push(`admin permission '${p}' does not belong to application '${application}'`);
    }
  }
  return out;
}

/** The admin area of one application: its sections, their permissions and their operations. */
export interface Admin {
  readonly application: ApplicationCode;
  readonly operatorsOnly: boolean;
  readonly sections: readonly AdminSection[];
  /** Every operation of every section, for `serveOperations` and the document. */
  readonly operations: readonly OperationData[];
  readonly problems: readonly string[];
  permissions(): readonly Permission[];
  operatorsOnlyPermissions(): readonly Permission[];
  operatorsOnlyConflicts(held: readonly string[]): readonly Permission[];
  /**
   * Checks the whole registry and binds the framework's own operations (navigation, about and the
   * config section). Each other section binds its operations with its own `bind`.
   */
  build(boot: Boot): Result<readonly BoundOperation[], StartupError>;
}

export function declareAdmin(options: AdminOptions): Admin {
  const { application } = options;
  const operatorsOnly = options.operatorsOnly === true;
  const view = consoleView(application);
  const auth = operatorsOnly
    ? ({ context: true, permission: view, operatorsOnly: true } as const)
    : ({ context: true, permission: view } as const);
  const navigation = operation({
    id: "getAdminNavigation",
    method: "GET",
    path: "/api/admin/navigation",
    summary: "The admin sections the caller may use",
    tags: ["admin"],
    auth,
    response: AdminNavigation,
  });
  const about = operation({
    id: "getAdminAbout",
    method: "GET",
    path: "/api/admin/about",
    summary: "What the application is and whether it is healthy",
    tags: ["admin"],
    auth,
    response: AdminAbout,
  });
  const own = adminSection({
    id: "about",
    title: "About",
    path: "/admin/about",
    permission: view,
    icon: "i-lucide-info",
    description: "What this application is and whether it is healthy.",
    operatorsOnly,
    operations: [navigation, about],
  });
  const config =
    options.config === undefined || options.config === false
      ? undefined
      : configAdmin(application, options.config === true ? {} : options.config);
  const sections = Object.freeze([
    own,
    ...(config !== undefined ? [config.section] : []),
    ...(options.sections ?? []),
  ]);
  const operations = Object.freeze(sections.flatMap((s) => s.operations));
  const problems: string[] = [];
  if (operatorsOnly) {
    for (const s of sections) {
      if (!s.operatorsOnly) {
        problems.push(
          `admin section '${s.id}' is not operators-only, but the admin area is declared operators-only: every section of it must be`,
        );
      }
    }
  }
  problems.push(...adminProblems(sections, application));
  const all = [...new Set(problems)];

  return Object.freeze({
    application,
    operatorsOnly,
    sections,
    operations,
    problems: all,
    permissions: () => sectionPermissions(sections),
    operatorsOnlyPermissions: () => operatorsOnlyPermissions(sections),
    operatorsOnlyConflicts: (held: readonly string[]) => operatorsOnlyConflicts(sections, held),
    build(boot: Boot): Result<readonly BoundOperation[], StartupError> {
      const doc = emitDocument({ operations, operationsOnly: true });
      const found = new Set([...(doc.ok ? [] : doc.error.problems.map((p) => p.message)), ...all]);
      if (found.size > 0) return err(startupError([...found].map((message) => ({ module: "admin", message }))));
      const startedAt = startedAtOf(boot);
      const opts = { logger: boot.logger, module: "admin" };
      return ok([
        bind(
          navigation,
          ({ ctx }) =>
            ok({
              sections: visibleTo(sections, ctx).map((s) => ({
                id: s.id,
                title: s.title,
                path: s.path,
                permission: s.permission,
                ...(s.icon !== undefined ? { icon: s.icon } : {}),
                ...(s.description !== undefined ? { description: s.description } : {}),
              })),
            }),
          opts,
        ),
        bind(
          about,
          async () => {
            const report = await boot.health.check();
            return ok({
              application,
              ...(options.framework !== undefined ? { framework: options.framework } : {}),
              environment: boot.appEnv,
              startedAt,
              ready: report.ready,
              checks: checksOf(report),
            });
          },
          opts,
        ),
        ...(config !== undefined ? config.bind(boot) : []),
      ]);
    },
  });
}

