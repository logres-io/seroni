import { h, type Attrs, type Child, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { cls, oneOf, orDefault, pick, spread } from "./kit.ts";

/** button.md's `variant`. */
export type ButtonVariant =
  | "primary"
  | "secondary"
  | "outline"
  | "ghost"
  | "destructive"
  | "text"
  | "destructive-outline"
  | "success-outline";

/** button.md's `size`. */
export type ButtonSize = "sm" | "md" | "lg" | "icon";

/** button.md's BASE class list (pagination links use it too). */
export const BUTTON_BASE =
  "inline-flex shrink-0 items-center justify-center border text-sm font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

const BUTTON_VARIANTS: Readonly<Record<ButtonVariant, string>> = {
  primary: "border-transparent bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 active:bg-primary/80",
  secondary: "border-transparent bg-foreground/5 text-foreground shadow-xs hover:bg-foreground/10 active:bg-foreground/15",
  outline: "border-border text-foreground hover:bg-foreground/5 active:bg-foreground/10",
  ghost: "border-transparent text-foreground hover:bg-foreground/5 active:bg-foreground/10",
  destructive: "border-transparent bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90 active:bg-destructive/80",
  text: "border-transparent text-primary hover:bg-primary/10 active:bg-primary/15",
  "destructive-outline": "border-destructive text-destructive hover:bg-destructive/5 active:bg-destructive/10",
  "success-outline": "border-success text-success hover:bg-success/5 active:bg-success/10",
};

const BUTTON_SIZES: Readonly<Record<ButtonSize, string>> = {
  sm: "h-8 gap-1.5 rounded-md px-3",
  md: "h-9 gap-2 rounded-lg px-4",
  lg: "h-10 gap-2 rounded-lg px-5",
  icon: "size-9 rounded-lg",
};

/** BASE + variant + size (button.md), for the places a spec styles another element as a button. */
export function buttonClasses(variant?: ButtonVariant, size?: ButtonSize): string {
  return cls(BUTTON_BASE, pick("button variant", BUTTON_VARIANTS, variant, "primary"), pick("button size", BUTTON_SIZES, size, "md"));
}

/** button.md's props. */
export interface ButtonProps {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  /** The `<button>` type; `"button"` by default, never the implicit submit. */
  readonly type?: string;
  /** Renders an `<a>` with the same classes instead of a `<button>`. */
  readonly href?: string;
  readonly disabled?: boolean;
  /** A leading Lucide icon (an icon-only button sets size `icon` and an `aria-label` in `attrs`). */
  readonly icon?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

function content(icon: string | undefined, children: Child[]): Child[] {
  return icon ? [Icon({ name: icon }), ...children] : children;
}

/** button.md. The children are the label. */
export function Button(p: ButtonProps, ...children: Child[]): Html {
  const classes = buttonClasses(p.variant, p.size);
  if (p.href) {
    if (p.disabled) {
      return h("a", spread({ class: cls(classes, "pointer-events-none opacity-50", p.class), "aria-disabled": "true", tabindex: "-1" }, p.attrs), ...content(p.icon, children));
    }
    return h("a", spread({ href: p.href, class: cls(classes, p.class) }, p.attrs), ...content(p.icon, children));
  }
  return h(
    "button",
    spread({ class: cls(classes, p.class), type: orDefault(p.type, "button"), disabled: p.disabled === true }, p.attrs),
    ...content(p.icon, children),
  );
}

/** legacy-fc-btn.md's `variant` (the hand-built `.fc-btn`). */
export type LegacyVariant =
  | "primary"
  | "primary-outline"
  | "secondary"
  | "outline"
  | "warn-outline"
  | "danger-outline"
  | "danger"
  | "warn"
  | "text"
  | "text-primary"
  | "link";

const LEGACY_VARIANTS: readonly LegacyVariant[] = [
  "primary",
  "primary-outline",
  "secondary",
  "outline",
  "warn-outline",
  "danger-outline",
  "danger",
  "warn",
  "text",
  "text-primary",
  "link",
];

/** legacy-fc-btn.md's props. */
export interface LegacyButtonProps {
  readonly variant?: LegacyVariant;
  readonly small?: boolean;
  readonly block?: boolean;
  readonly type?: string;
  readonly href?: string;
  readonly disabled?: boolean;
  /** A leading icon (class `size-[1rem]`, as the hand-built parts use). */
  readonly icon?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** The classes of a `.fc-btn`. */
export function legacyButtonClasses(p: Pick<LegacyButtonProps, "variant" | "small" | "block" | "class">): string {
  return cls(`fc-btn fc-btn-${oneOf("legacy button variant", p.variant, "primary", LEGACY_VARIANTS)}`, p.small && "fc-btn-sm", p.block && "fc-btn-block", p.class);
}

/** legacy-fc-btn.md (`.fc-btn`), the button of the hand-built components (page header, toolbar, confirm dialog, drawer). */
export function LegacyButton(p: LegacyButtonProps, ...children: Child[]): Html {
  const icon = p.icon ? Icon({ name: p.icon, class: "size-[1rem]" }) : null;
  if (p.href) {
    return h(
      "a",
      spread({ "aria-disabled": p.disabled ? "true" : undefined, href: p.disabled ? undefined : p.href, class: legacyButtonClasses(p) }, p.attrs),
      icon,
      ...children,
    );
  }
  return h("button", spread({ type: orDefault(p.type, "button"), class: legacyButtonClasses(p), disabled: p.disabled === true }, p.attrs), icon, ...children);
}

/** legacy-fc-btn.md's `.fc-icon-btn` (a round ghost icon button). */
export interface IconButtonProps {
  readonly icon: string;
  /** The accessible name (`aria-label`). */
  readonly label: string;
  readonly type?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** `.fc-icon-btn` (a drawer's close, a toolbar's refresh). */
export function IconButton(p: IconButtonProps): Html {
  return h(
    "button",
    spread({ type: orDefault(p.type, "button"), class: cls("fc-icon-btn", p.class), "aria-label": p.label }, p.attrs),
    Icon({ name: p.icon, class: "size-[1rem]" }),
  );
}
