/**
 * The server-rendered admin area (admin-ui contract; Go `go/ui/fwui/adminui`): the admin shell and the pages of
 * the framework's admin sections, here about, config, event types and roles, over the sections' typed operations.
 *
 * ```ts
 * const shell = EditableShell.create((req, ctx) => appShellProps(req, ctx));
 * const built = ui.build(boot, { views: { shell: shell.component } });
 * const pages = AdminPages.create(built.value, admin, { operations: bound, backTo: "/orders", shell });
 * ```
 */
export { AdminPages, ADMIN_UI_MODULE, DEFAULT_PAGE_SIZE, type AdminPagesOptions } from "./adminui.ts";
export { EditableShell } from "./shell.ts";
export {
  ABOUT,
  ACTIVITY,
  AdminFailure,
  BASE,
  CONFIG,
  EVENT_TYPES,
  ROLES,
  STANDARD_IDS,
  USERS,
  WORKFLOWS,
  sectionPath,
  type Decoded,
  type Kernel,
  type PageHandler,
  type PageRoute,
  type PathParams,
  type RenderOptions,
  type SectionPage,
  type Translate,
  type Viewer,
} from "./kernel.ts";
export { SECTION_PAGES } from "./sections.ts";
