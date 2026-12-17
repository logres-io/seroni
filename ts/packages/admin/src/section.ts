import type { ApplicationCode, Permission } from "@seroni/core";
import { permission } from "@seroni/core";
import type { OperationData } from "@seroni/openapi";

/** Every operation of the admin area is under this path. */
export const API_PREFIX = "/api/admin/";
/** The page address of the admin area; a section's path is it or under it. */
export const PATH_PREFIX = "/admin";

const ID_RE = /^[a-z][a-z0-9-]*$/;
const PERMISSION_RE = /^[^:\s]+:[^:\s]+:[^:\s]+:[^:\s]+$/;

export interface AdminSectionSpec {
  /** `[a-z][a-z0-9-]*`, unique in the application. */
  readonly id: string;
  readonly title: string;
  /** The address the section is shown at: `/admin` or under it, unique in the application. */
  readonly path: string;
  /** `{app}:admin:{section}:{action}`: who sees the section in the navigation. */
  readonly permission: string;
  /** An icon name such as `i-lucide-users`. */
  readonly icon?: string;
  readonly description?: string;
  /**
   * For platform operators only: the navigation hides the section from everybody else, and each of
   * its operations must itself be declared with `operatorsOnly: true` (that is where the gate is).
   */
  readonly operatorsOnly?: boolean;
  /** The operations the section serves, each under `/api/admin/` with a permission of its own. */
  readonly operations?: readonly OperationData[];
}

export interface AdminSection extends AdminSectionSpec {
  readonly operatorsOnly: boolean;
  readonly operations: readonly OperationData[];
}

/** Makes a section. Nothing is refused here: mistakes are reported with every other start-up problem. */
export function adminSection(spec: AdminSectionSpec): AdminSection {
  return Object.freeze({
    ...spec,
    operatorsOnly: spec.operatorsOnly ?? false,
    operations: Object.freeze([...(spec.operations ?? [])]),
  });
}

/** The permission `{app}:admin:{section}:{action}`. */
export function adminPermission(application: ApplicationCode, section: string, action: string): Permission {
  return permission(`${application}:admin:${section}:${action}`);
}

/** The permission that opens the admin area: `{app}:admin:console:view`. */
export function consoleView(application: ApplicationCode): Permission {
  return adminPermission(application, "console", "view");
}

/** The rules a section can be checked for alone (admin contract section 2). */
export function sectionProblems(s: AdminSection): readonly string[] {
  const out: string[] = [];
  if (!ID_RE.test(s.id)) out.push("the id must match [a-z][a-z0-9-]*");
  if (s.title.trim() === "") out.push("the title is blank");
  if (s.path !== PATH_PREFIX && !s.path.startsWith(`${PATH_PREFIX}/`)) {
    out.push(`the path must be ${PATH_PREFIX} or under it`);
  }
  if (!PERMISSION_RE.test(s.permission)) out.push("the permission must have four ':'-separated segments");
  for (const op of s.operations) {
    const label = op.id !== "" ? op.id : `${op.method} ${op.path}`;
    if (op.permission === undefined) out.push(`operation ${label} has no required permission`);
    else if (!PERMISSION_RE.test(op.permission)) {
      out.push(`operation ${label}: the permission must have four ':'-separated segments`);
    }
    if (!op.path.startsWith(API_PREFIX)) out.push(`operation ${label} must be under ${API_PREFIX}`);
    if (s.operatorsOnly && !op.operatorsOnly) {
      out.push(
        `operation ${label} is in an operators-only section but is not declared with operatorsOnly: true, so it would not require a platform operator`,
      );
    }
  }
  return out;
}
