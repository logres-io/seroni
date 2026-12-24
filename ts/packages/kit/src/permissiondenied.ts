import { fragment, h, id, refuse, render, withContext, type Attrs, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { LIGHT_DISMISS, htmlMessage, oneOf } from "./kit.ts";

/** Which of the two cases the dialog shows. */
export type PermissionDeniedKind = "denied" | "session";

/** permission-denied-dialog.md: the case from the server's message (a message that mentions the session, expiry or authentication is a session problem). */
export function permissionDeniedKindOf(message: string): PermissionDeniedKind {
  const m = message.toLowerCase();
  return ["session", "expired", "authenticated"].some((w) => m.includes(w)) ? "session" : "denied";
}

/** permission-denied-dialog.md's Props table. */
export interface PermissionDeniedDialogProps {
  readonly id: string;
  readonly kind?: PermissionDeniedKind;
  readonly message?: string;
  /** Shown for the denied case when known. */
  readonly requiredPermission?: string;
  /** The "Go to Dashboard" target; required for the denied case (the kit names no application path). */
  readonly homeUrl?: string;
  /** The "Log In Again" target; required for the session case, likewise. */
  readonly loginUrl?: string;
  /** Shows the dialog when the markup arrives (a patch from the server). */
  readonly open?: boolean;
}

/** An application path the caller must supply: the kit has no defaults of its own (contract section 7). */
function required(rule: string, value: string | undefined): string {
  if (value === undefined || value === "") refuse(`kit: ${rule} (the kit names no application path; contract section 7)`);
  return value;
}

// Private: it differs from form.ts's formDialogAttrs (no dirty guard; a session dialog cannot be dismissed).
function dialogAttrs(expired: boolean, open: boolean | undefined): Attrs {
  const a: Record<string, string> = expired ? { closedby: "none", "data-on:cancel": "evt.preventDefault()" } : { closedby: "any", "data-on:click": LIGHT_DISMISS };
  if (open) a["data-init"] = "el.showModal()";
  // the order of Go's sorted attribute map
  return Object.fromEntries(Object.entries(a).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

/** permission-denied-dialog.md: the modal shown on a 403 or an expired session. */
export function PermissionDeniedDialog(p: PermissionDeniedDialogProps): Html {
  const kind = oneOf<PermissionDeniedKind>("permission-denied kind", p.kind, "denied", ["denied", "session"]);
  const expired = kind === "session";
  const did = id(p.id);
  return withContext((cx) =>
    h(
      "dialog",
      {
        id: did,
        "data-preserve-attr": "open",
        class: "fc-dialog w-[26rem] max-w-[calc(100vw-2rem)]",
        role: "alertdialog",
        "aria-labelledby": `${did}-title`,
        "aria-describedby": `${did}-desc`,
        ...dialogAttrs(expired, p.open),
      },
      h("div", { class: "fc-dialog-header" }, h("span", { id: `${did}-title` }, cx.messages.t(expired ? "kit.permission_denied.expired_title" : "kit.permission_denied.denied_title"))),
      h(
        "div",
        { class: "fc-dialog-body flex flex-col items-center gap-3 text-center" },
        expired
          ? h("span", { class: "flex size-16 items-center justify-center rounded-full bg-yellow-500/15 text-yellow-600" }, Icon({ name: "clock", class: "size-7" }))
          : h("span", { class: "flex size-16 items-center justify-center rounded-full bg-red-500/15 text-red-600" }, Icon({ name: "lock", class: "size-7" })),
        h("p", { id: `${did}-desc`, class: "text-[15px] leading-normal" }, p.message),
        !expired && p.requiredPermission
          ? h(
              "p",
              { class: "text-[13px] text-muted-foreground" },
              htmlMessage(cx, "kit.permission_denied.required", {
                // the permission is escaped by h(); the message's own text by htmlMessage
                permission: render(h("code", { class: "rounded bg-foreground/10 px-1.5 py-0.5 text-xs" }, p.requiredPermission), cx),
              }),
            )
          : null,
        !expired ? h("p", { class: "text-[13px] text-muted-foreground" }, cx.messages.t("kit.permission_denied.contact_admin")) : null,
      ),
      h(
        "div",
        { class: "fc-dialog-footer" },
        expired
          ? h(
              "a",
              {
                class: "fc-btn fc-btn-primary",
                autofocus: true,
                href: required("PermissionDeniedDialogProps.loginUrl is required when kind is session", p.loginUrl),
              },
              cx.messages.t("kit.permission_denied.log_in_again"),
            )
          : fragment(
              h("button", { type: "button", class: "fc-btn fc-btn-text", autofocus: true, "data-on:click": "history.back()" }, cx.messages.t("kit.permission_denied.go_back")),
              " ",
              h(
                "a",
                { class: "fc-btn fc-btn-primary", href: required("PermissionDeniedDialogProps.homeUrl is required when kind is denied", p.homeUrl) },
                cx.messages.t("kit.permission_denied.go_dashboard"),
              ),
            ),
      ),
    ),
  );
}
