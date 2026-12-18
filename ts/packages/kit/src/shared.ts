/**
 * Class strings and helpers shared by more than one kit file. Not exported from the package: each is part of the
 * look the fixtures pin, not API.
 */
export const DIALOG_OVERLAY = "fixed inset-0 z-50 size-full max-h-none max-w-none items-start justify-center overflow-y-auto bg-background/80 p-4 text-foreground backdrop-blur-sm open:flex opacity-0 open:opacity-100 starting:open:opacity-0 [transition:opacity_200ms_ease-out,display_200ms_allow-discrete]";
export const DIALOG_CONTENT = "relative my-auto flex w-full max-w-lg flex-col gap-4 rounded-xl border border-border bg-card p-6 text-card-foreground shadow-sm scale-95 opacity-0 in-[[open]]:scale-100 in-[[open]]:opacity-100 starting:in-[[open]]:scale-95 starting:in-[[open]]:opacity-0 [transition:scale_200ms_ease-out,opacity_200ms_ease-out]";
export const DIALOG_HEADER = "flex flex-col gap-1.5";
export const DIALOG_TITLE = "text-lg leading-none font-semibold";
export const DIALOG_DESCRIPTION = "text-sm text-muted-foreground";
export const DIALOG_FOOTER = "flex flex-wrap items-center justify-end gap-2";
export const CONTROL_WRAP = "peer relative inline-flex shrink-0 has-[:disabled]:opacity-50";
export const CHECKBOX = "peer size-4 shrink-0 appearance-none rounded-[4px] border border-input bg-background transition-colors outline-none checked:border-primary checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";
export const CHECKBOX_MARK = "pointer-events-none absolute inset-0 m-auto size-3.5 text-primary-foreground opacity-0 peer-checked:opacity-100";
export const LABEL = "flex items-center gap-2 text-sm leading-none font-medium select-none peer-disabled:pointer-events-none peer-disabled:opacity-50 peer-has-[:disabled]:pointer-events-none peer-has-[:disabled]:opacity-50 has-[+:disabled]:pointer-events-none has-[+:disabled]:opacity-50 has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50";
export const SUBMIT_ON_CHANGE = "el.form.requestSubmit()";

/** An empty string as absent, for an optional attribute Go leaves out when empty. */
export function some(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

/** table-toolbar.md's popover positioning expression (the filters popover, a row-actions menu). */
export const POPOVER_ANCHOR_EXPR =
  "evt.newState === 'open' && (el.style.top = (el.previousElementSibling.getBoundingClientRect().bottom + 6) + 'px'); evt.newState === 'open' && (el.style.left = Math.max(16, el.previousElementSibling.getBoundingClientRect().right - el.offsetWidth) + 'px')";

/** A row-actions or context-menu item's classes (Go's menuItemClasses): red when destructive. */
export function menuItemClasses(a: { readonly destructive?: boolean }): string {
  return a.destructive === true ? "fc-menu-item danger" : "fc-menu-item";
}
