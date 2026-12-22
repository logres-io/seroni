import { h, id, withContext, type Attrs, type Child, type Flash, type FlashKind, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { cls, oneOf, orDefault, pick, spread } from "./kit.ts";

/** badge.md's `variant`. */
export type BadgeVariant =
  | "primary"
  | "secondary"
  | "outline"
  | "destructive"
  | "success"
  | "info"
  | "warn"
  | "primary-solid"
  | "destructive-solid"
  | "success-solid"
  | "info-solid"
  | "warn-solid";

const BADGE_BASE =
  "inline-flex w-fit shrink-0 items-center justify-center gap-1 rounded-[var(--fc-radius-tag)] border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap";

const BADGE_VARIANTS: Readonly<Record<BadgeVariant, string>> = {
  primary: "border-transparent bg-tag-primary text-tag-primary-foreground",
  secondary: "border-transparent bg-foreground/5 text-foreground",
  outline: "border-border text-foreground",
  destructive: "border-transparent bg-tag-danger text-tag-danger-foreground",
  success: "border-transparent bg-tag-success text-tag-success-foreground",
  info: "border-transparent bg-tag-info text-tag-info-foreground",
  warn: "border-transparent bg-tag-warn text-tag-warn-foreground",
  "primary-solid": "border-transparent bg-primary text-primary-foreground",
  "destructive-solid": "border-transparent bg-destructive text-destructive-foreground",
  "success-solid": "border-transparent bg-success text-success-foreground",
  "info-solid": "border-transparent bg-info text-info-foreground",
  "warn-solid": "border-transparent bg-warning text-warning-foreground",
};

/** badge.md's props. */
export interface BadgeProps {
  readonly variant?: BadgeVariant;
  /** Renders the badge as a link. */
  readonly href?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** badge.md: a status pill; the children are the label. */
export function Badge(p: BadgeProps, ...children: Child[]): Html {
  const classes = cls(BADGE_BASE, pick("badge variant", BADGE_VARIANTS, p.variant, "primary"), p.class);
  if (p.href) return h("a", spread({ href: p.href, class: classes }, p.attrs), ...children);
  return h("span", spread({ class: classes }, p.attrs), ...children);
}

/** tag.md's `severity`. */
export type TagSeverity = "success" | "info" | "warn" | "danger" | "secondary" | "primary";

const TAG_SEVERITIES: readonly TagSeverity[] = ["success", "info", "warn", "danger", "secondary", "primary"];

/** tag.md's props. */
export interface TagProps {
  /** Defaults to `secondary`. */
  readonly severity?: TagSeverity;
  readonly label?: string;
}

/** tag.md (hand-built `.fc-tag`). */
export function Tag(p: TagProps): Html {
  return h("span", { class: `fc-tag fc-tag-${oneOf("tag severity", p.severity, "secondary", TAG_SEVERITIES)}` }, p.label);
}

/** alert.md's `variant`. */
export type AlertVariant = "neutral" | "destructive" | "warn";

const ALERT_BASE =
  "grid w-full grid-cols-[0_1fr] items-start gap-y-1 rounded-lg border bg-background px-4 py-3 text-sm has-[>svg]:grid-cols-[1rem_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-0.5";

const ALERT_VARIANTS: Readonly<Record<AlertVariant, string>> = {
  neutral: "border-border text-foreground",
  destructive: "border-destructive/50 text-destructive",
  warn: "border-warning/50 text-warning",
};

const ALERT_ROLES: readonly ("" | "alert" | "status")[] = ["", "alert", "status"];

/** alert.md's props. */
export interface AlertProps {
  readonly variant?: AlertVariant;
  /** `""`, `"alert"` or `"status"`: only for messages inserted during the visit. */
  readonly role?: "" | "alert" | "status";
  readonly icon?: string;
  readonly title?: string;
  readonly description?: string | undefined;
  readonly id?: string;
  readonly class?: string;
}

/** alert.md: an inline notice; the children follow the description. */
export function Alert(p: AlertProps, ...children: Child[]): Html {
  const role = oneOf("alert role", p.role, "", ALERT_ROLES);
  return h(
    "div",
    {
      id: p.id ? id(p.id) : undefined,
      class: cls(ALERT_BASE, pick("alert variant", ALERT_VARIANTS, p.variant, "neutral"), p.class),
      role: role === "" ? undefined : role,
    },
    p.icon ? Icon({ name: p.icon }) : null,
    p.title ? h("p", { class: "col-start-2 font-medium tracking-tight" }, p.title) : null,
    p.description ? h("div", { class: "col-start-2 text-sm text-muted-foreground" }, p.description) : null,
    ...children,
  );
}

/** flash-banner.md's props. */
export interface FlashBannerProps {
  /** `success` (default) or `error`. */
  readonly kind?: FlashKind;
  readonly message?: string;
  /** Defaults to `status`; `alert` for errors needing attention. */
  readonly role?: "status" | "alert";
  /** Removes the banner after 5s. */
  readonly autoDismiss?: boolean;
}

/** flash-banner.md. */
export function FlashBanner(p: FlashBannerProps): Html {
  return h(
    "div",
    {
      role: oneOf("flash banner role", p.role, "status", ["status", "alert"]),
      class: `fc-banner fc-banner-${oneOf<FlashKind>("flash banner kind", p.kind, "success", ["success", "error"])} mb-4`,
      "data-init__delay.5s": p.autoDismiss ? "el.remove()" : undefined,
    },
    p.message,
  );
}

const FLASH_KINDS: readonly FlashKind[] = ["success", "info", "warn", "error"];

function flashKind(p: Flash): FlashKind {
  return oneOf("flash kind", p.kind, "success", FLASH_KINDS);
}

function flashIcon(kind: FlashKind): string {
  switch (kind) {
    case "info":
      return "info";
    case "warn":
      return "triangle-alert";
    case "error":
      return "circle-x";
    default:
      return "circle-check";
  }
}

/** flash-stack.md's flash message: success and info fade after 3s and 5s unless persistent; warn and error stay. */
export function FlashMessage(p: Flash): Html {
  const kind = flashKind(p);
  const alert = kind === "warn" || kind === "error";
  const lifetime = alert || p.persistent === true ? "" : kind === "info" ? "5s" : "3s";
  return withContext((cx) =>
    h(
      "div",
      spread(
        {
          class: `fc-flash fc-flash-${kind}`,
          role: alert ? "alert" : undefined,
          "data-init__delay.3s": lifetime === "3s" ? "el.remove()" : undefined,
          "data-init__delay.5s": lifetime === "5s" ? "el.remove()" : undefined,
        },
        p.attrs,
      ),
      Icon({ name: flashIcon(kind), class: "fc-flash-icon" }),
      h(
        "div",
        { class: "fc-flash-body" },
        h("span", { class: "fc-flash-summary" }, p.summary),
        p.detail ? h("span", { class: "fc-flash-detail" }, p.detail) : null,
      ),
      h(
        "button",
        { type: "button", class: "fc-flash-dismiss", "aria-label": cx.messages.t("kit.flash.dismiss"), "data-on:click": "el.parentElement.remove()" },
        Icon({ name: "x", class: "size-[0.9rem]" }),
      ),
    ),
  );
}

/** flash-stack.md's datastar-fetch listener: a failed request appends one generic message from the stack's templates. */
const FLASH_FALLBACK_EXPR =
  "const t = evt.detail.type, s = evt.detail.argsRaw.status; " +
  "const k = t === 'retrying' || t === 'retries-failed' ? 'offline' : t === 'error' && s !== '401' ? (s === '403' ? 'refused' : 'failed') : ''; " +
  "k && !el.querySelector(':scope > [data-flash-fallback=' + k + ']') && el.append(el.querySelector(':scope > template[data-flash-template=' + k + ']').content.cloneNode(true))";

const FLASH_FALLBACKS: readonly { readonly key: string; readonly kind: FlashKind }[] = [
  { key: "refused", kind: "error" },
  { key: "failed", kind: "error" },
  { key: "offline", kind: "warn" },
];

/** flash-stack.md's props. */
export interface FlashStackProps {
  readonly id: string;
}

/** flash-stack.md: the live region server patches append messages to; the children are messages rendered with the page. */
export function FlashStack(p: FlashStackProps, ...children: Child[]): Html {
  return withContext((cx) =>
    h(
      "div",
      { id: id(p.id), class: "fc-flash-stack", "aria-live": "polite", "data-on:datastar-fetch": FLASH_FALLBACK_EXPR },
      ...FLASH_FALLBACKS.map((f) =>
        h(
          "template",
          { "data-flash-template": f.key },
          FlashMessage({
            kind: f.kind,
            summary: cx.messages.t(`kit.flash_fallback.${f.key}.summary`),
            detail: cx.messages.t(`kit.flash_fallback.${f.key}.detail`),
            attrs: { "data-flash-fallback": f.key },
          }),
        ),
      ),
      ...children,
    ),
  );
}

/** spinner.md's props. */
export interface SpinnerProps {
  /** The size class; default `size-6`. */
  readonly size?: string;
  /** The accessible name (default "Loading"). */
  readonly label?: string;
  /** `aria-hidden` instead of a name (inside a labelled button). */
  readonly decorative?: boolean;
}

/** spinner.md (Lucide loader-circle, animate-spin). */
export function Spinner(p: SpinnerProps): Html {
  if (p.decorative) return Icon({ name: "loader-circle", class: cls("animate-spin", p.size) });
  return withContext((cx) =>
    Icon({
      name: "loader-circle",
      class: cls("animate-spin", orDefault(p.size, "size-6")),
      label: orDefault(p.label, cx.messages.t("kit.spinner.loading")),
    }),
  );
}

/** skeleton.md's props. */
export interface SkeletonProps {
  /** The size and shape classes, e.g. `h-4 w-3/4`. */
  readonly class?: string;
}

/** skeleton.md: a pulsing, decorative placeholder. */
export function Skeleton(p: SkeletonProps): Html {
  return h("div", { class: cls("animate-pulse rounded-md bg-foreground/10", p.class), "aria-hidden": "true" });
}

/** One breadcrumb item; the last one, or one without `href`, is the current page. */
export interface Crumb {
  readonly label: string;
  readonly href?: string;
}

/** breadcrumb.md's props. */
export interface BreadcrumbProps {
  readonly items?: readonly Crumb[];
}

/** breadcrumb.md. */
export function Breadcrumb(p: BreadcrumbProps): Html {
  const items = p.items ?? [];
  return withContext((cx) =>
    h(
      "nav",
      { "aria-label": cx.messages.t("kit.breadcrumb.label") },
      h(
        "ol",
        { class: "flex flex-wrap items-center gap-2 text-sm text-muted-foreground" },
        ...items.flatMap((it, i) => [
          i > 0 ? h("li", { "aria-hidden": "true" }, Icon({ name: "chevron-right", class: "size-3.5" })) : null,
          h(
            "li",
            { class: "inline-flex items-center gap-2" },
            it.href && i < items.length - 1
              ? h("a", { href: it.href, class: "transition-colors hover:text-foreground" }, it.label)
              : h("span", { "aria-current": "page", class: "font-medium text-foreground" }, it.label),
          ),
        ]),
      ),
    ),
  );
}

/** empty-state.md's props. */
export interface EmptyStateProps {
  readonly message?: string;
  /** Defaults to `inbox`. */
  readonly icon?: string;
  /** Renders "Clear filters" (only when a filter is active). */
  readonly clearHref?: string;
  /** Adds `role="status"` (when it appears after a filter change). */
  readonly status?: boolean;
}

/** empty-state.md. */
export function EmptyState(p: EmptyStateProps): Html {
  return withContext((cx) =>
    h(
      "div",
      { class: "fc-empty", role: p.status ? "status" : undefined },
      Icon({ name: orDefault(p.icon, "inbox"), class: "size-12" }),
      h("span", {}, p.message),
      p.clearHref ? h("a", { href: p.clearHref, class: "fc-btn fc-btn-text-primary" }, cx.messages.t("kit.empty_state.clear_filters")) : null,
    ),
  );
}

/** page-header.md's props. */
export interface PageHeaderProps {
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  /** The right-aligned slot (the wrapper is always rendered). */
  readonly actions?: Child | undefined;
}

/** page-header.md: title, subtitle and actions. */
export function PageHeader(p: PageHeaderProps): Html {
  return h(
    "header",
    { class: "fc-page-header" },
    h("div", {}, h("h1", { class: "fc-page-title" }, p.title), p.subtitle ? h("p", { class: "fc-page-subtitle" }, p.subtitle) : null),
    h("div", { class: "flex items-center gap-2" }, p.actions),
  );
}
