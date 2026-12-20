import { h, withContext, type Attrs, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";

/** The user's theme (app-shell.md, Theme): follow the system, or always light or dark. */
export type ThemeChoice = "system" | "light" | "dark";

/** The cookie holding an explicit choice (`light` or `dark`; absent is system). */
export const THEME_COOKIE = "fc_theme";

/** The cookie holding the system scheme the page last observed (`light` or `dark`). */
export const SCHEME_COOKIE = "fc_scheme";

/** The attributes every kit cookie is written with (one year, the whole site). */
export const COOKIE_TAIL = ";path=/;max-age=31536000;samesite=lax";

/** The theme as the server draws it: a choice that is none of the three is system (Go's `validTheme`). */
function validTheme(c: string | undefined): ThemeChoice {
  return c === "light" || c === "dark" ? c : "system";
}

/** Runs on `<html>`: in system mode follows the OS scheme (now and on change) and records it in `fc_scheme`. */
const THEME_WATCH_EXPR =
  "const m = window.matchMedia('(prefers-color-scheme: dark)'); " +
  `const sync = () => { if ($theme !== 'system') return; $dark = m.matches; document.cookie = 'fc_scheme=' + (m.matches ? 'dark' : 'light') + '${COOKIE_TAIL}' }; ` +
  "sync(); m.addEventListener('change', sync)";

/**
 * app-shell.md, Theme: the attributes of `<html>` for the theme: the class the server draws (`dark` resolved from the
 * cookies), the `theme` and `dark` signals, the class binding and the system-scheme watcher.
 */
export function themeHtmlAttrs(choice: ThemeChoice, dark: boolean): Attrs {
  return {
    "data-signals:theme": `'${validTheme(choice)}'`,
    "data-signals:dark": dark ? "true" : "false",
    "data-class:dark": "$dark",
    "data-init": THEME_WATCH_EXPR,
    ...(dark ? { class: "dark" } : {}),
  };
}

interface ThemeOption {
  readonly choice: ThemeChoice;
  readonly key: string;
  readonly icon: string;
  readonly click: string;
}

const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    choice: "system",
    key: "kit.theme.system",
    icon: "monitor",
    click: `$theme = 'system'; $dark = window.matchMedia('(prefers-color-scheme: dark)').matches; document.cookie = 'fc_theme=;path=/;max-age=0;samesite=lax'; document.cookie = 'fc_scheme=' + ($dark ? 'dark' : 'light') + '${COOKIE_TAIL}'`,
  },
  { choice: "light", key: "kit.theme.light", icon: "sun", click: `$theme = 'light'; $dark = false; document.cookie = 'fc_theme=light${COOKIE_TAIL}'` },
  { choice: "dark", key: "kit.theme.dark", icon: "moon", click: `$theme = 'dark'; $dark = true; document.cookie = 'fc_theme=dark${COOKIE_TAIL}'` },
];

/** app-shell.md, Theme: the user menu's theme picker, three toggle buttons; the pressed state starts from `current`. */
export function ThemeChoices(current: ThemeChoice): Html {
  const now = validTheme(current);
  return withContext((cx) =>
    h(
      "div",
      { class: "fc-theme-choice", role: "group", "aria-label": cx.messages.t("kit.theme.label") },
      THEME_OPTIONS.map((o) =>
        h(
          "button",
          {
            type: "button",
            class: "fc-theme-option",
            "aria-pressed": now === o.choice ? "true" : "false",
            "data-attr:aria-pressed": `$theme === '${o.choice}' ? 'true' : 'false'`,
            "data-on:click": o.click,
          },
          Icon({ name: o.icon, class: "size-[0.95rem]" }),
          cx.messages.t(o.key),
        ),
      ),
    ),
  );
}

/**
 * The value of the named cookie of the request, or `""`: the first cookie of that name whose value Go's `net/http`
 * accepts (a valid name, surrounding quotes removed, no control character, `"`, `;` or `\` in the value).
 */
export function cookieValue(req: Request, name: string): string {
  const header = req.headers.get("cookie");
  if (header === null) return "";
  for (let part of header.split(";")) {
    part = part.trim();
    if (part === "") continue;
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq) !== name) continue;
    let value = part.slice(eq + 1);
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!/^[\x20\x21\x23-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(value)) continue;
    return value;
  }
  return "";
}

/**
 * app-shell.md, Theme (contract section 10): reads the theme cookies. `choice` is `fc_theme` (anything but `light` and
 * `dark` is system); `dark` is true for an explicit dark, and in system mode when `fc_scheme` last said dark, so a dark
 * page does not flash light before Datastar runs.
 */
export function themeFromRequest(req: Request): { readonly choice: ThemeChoice; readonly dark: boolean } {
  const choice = validTheme(cookieValue(req, THEME_COOKIE));
  const dark = choice === "dark" || (choice === "system" && cookieValue(req, SCHEME_COOKIE) === "dark");
  return { choice, dark };
}
