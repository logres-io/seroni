import { h, id, signal, withContext, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { cls, jsq, orDefault } from "./kit.ts";

const INPUT_CLASSES =
  "h-9 w-full min-w-0 rounded-lg border border-input bg-card px-3 text-sm transition-colors outline-none placeholder:text-muted-foreground file:mr-3 file:h-full file:border-0 file:bg-transparent file:text-sm file:font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";

/** password-input.md's props. */
export interface PasswordInputProps {
  readonly id: string;
  readonly name?: string;
  /** The base of the two signals the control keeps: `{signal}Show` and `{signal}Score` (camelCase, unique per page). */
  readonly signal: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  /** The id of the error text (aria-describedby, after the strength line). */
  readonly describedBy?: string;
  /** "new-password" (default) or "current-password". */
  readonly autocomplete?: string;
  /** Shows the strength meter (default off). */
  readonly meter?: boolean;
  readonly class?: string;
}

/** The advisory strength rule (password-input.md): under 8 characters is 1; from 8, a point each for 12+, 16+, mixed case, a digit, a symbol; at most 4. */
function scoreExpr(sig: string): string {
  return `const v = el.value; $${signal(sig)}Score = !v ? 0 : v.length < 8 ? 1 : Math.min(4, 1 + (v.length >= 12) + (v.length >= 16) + (/[a-z]/.test(v) && /[A-Z]/.test(v)) + /\\d/.test(v) + /[^A-Za-z0-9]/.test(v))`;
}

/** password-input.md: a password field with a show/hide toggle and an optional advisory strength meter. */
export function PasswordInput(p: PasswordInputProps): Html {
  return withContext((cx) => {
    const show = `$${signal(p.signal)}Show`;
    const score = `$${signal(p.signal)}Score`;
    const meter = p.meter === true;
    const describedBy = meter ? `${id(p.id)}-strength ${p.describedBy ?? ""}`.trim() : (p.describedBy ?? "");
    const showText = cx.messages.t("kit.password.show");
    return h(
      "div",
      { class: cls("fc-password", p.class), "data-signals": `{${signal(p.signal)}Show: false, ${signal(p.signal)}Score: 0}` },
      h(
        "div",
        { class: "relative" },
        h("input", {
          type: "password",
          class: `${INPUT_CLASSES} pr-10`,
          id: id(p.id),
          name: p.name ? p.name : undefined,
          autocomplete: orDefault(p.autocomplete, "new-password"),
          placeholder: p.placeholder ? p.placeholder : undefined,
          required: p.required === true,
          disabled: p.disabled === true,
          "aria-invalid": p.invalid ? "true" : undefined,
          "aria-describedby": describedBy === "" ? undefined : describedBy,
          "data-attr:type": `${show} ? 'text' : 'password'`,
          "data-on:input": meter ? scoreExpr(p.signal) : undefined,
        }),
        " ",
        h(
          "button",
          {
            type: "button",
            class: "fc-password-toggle",
            "aria-label": showText,
            "aria-controls": id(p.id),
            disabled: p.disabled === true,
            "data-attr:aria-label": `${show} ? ${jsq(cx.messages.t("kit.password.hide"))} : ${jsq(showText)}`,
            "data-on:click": `${show} = !${show}`,
          },
          h("span", { "data-show": `!${show}` }, Icon({ name: "eye", class: "size-4" })),
          " ",
          h("span", { "data-show": show, style: "display: none" }, Icon({ name: "eye-off", class: "size-4" })),
        ),
      ),
      meter
        ? [
            h(
              "div",
              { class: "fc-password-meter", "aria-hidden": "true", "data-score": "0", "data-attr:data-score": `String(${score})` },
              h("span"),
              h("span"),
              h("span"),
              h("span"),
            ),
            h("p", {
              id: `${id(p.id)}-strength`,
              class: "fc-password-strength",
              "aria-live": "polite",
              "data-text": `['', ${jsq(cx.messages.t("kit.password.weak"))}, ${jsq(cx.messages.t("kit.password.fair"))}, ${jsq(cx.messages.t("kit.password.good"))}, ${jsq(cx.messages.t("kit.password.strong"))}][${score}]`,
            }),
            h("p", { class: "fc-password-help" }, cx.messages.t("kit.password.help")),
          ]
        : null,
    );
  });
}
