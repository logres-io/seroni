import type { Context } from "@seroni/core";
import { AppShell, type AppShellProps } from "@seroni/kit";
import type { ShellComponent } from "@seroni/views";

/**
 * The application's app shell as something a page may edit for itself (admin-ui contract section 11; Go
 * `views.WithShellEdit`). `@seroni/views` has no per-page shell edit, so the application builds its shell from this:
 * `props` answers the shell's props for a request as the application's shell function does, `component` is what goes
 * in `ViewsOptions.shell`, and the admin pages call {@link edit} before they render, which replaces the navigation
 * for that one page. A request nobody edited gets the props unchanged.
 *
 * ```ts
 * const shell = EditableShell.create((req, ctx) => ({ logoHref: "/orders", nav, user, ... }));
 * const built = ui.build(boot, { views: { shell: shell.component } });
 * const pages = AdminPages.create(built.value, admin, { operations, shell });
 * ```
 */
export class EditableShell {
  /** Goes in `ViewsOptions.shell`. */
  readonly component: ShellComponent;
  readonly #edits = new WeakMap<Request, (p: AppShellProps) => AppShellProps>();

  private constructor(props: (req: Request, ctx: Context | undefined) => AppShellProps | undefined) {
    this.component = (req, ctx) => {
      const p = props(req, ctx);
      if (p === undefined) return undefined;
      const edit = this.#edits.get(req);
      const final = edit === undefined ? p : edit(p);
      return (children) => AppShell(final, children);
    };
  }

  /** A shell over the application's props function (`undefined` for a request that has no shell). */
  static create(props: (req: Request, ctx: Context | undefined) => AppShellProps | undefined): EditableShell {
    return new EditableShell(props);
  }

  /** Edits the shell's props for the page answering this request. */
  edit(req: Request, fn: (p: AppShellProps) => AppShellProps): void {
    this.#edits.set(req, fn);
  }
}
