import { INPUT_CLASSES, FIELD_DESC_CLASSES } from "./forms.ts";
import { h, id, withContext, type Html } from "@seroni/views";
import { cls, htmlMessage, orDefault } from "./kit.ts";

// The form-control class lists of forms.templ (the field specs); module-private until a forms port exports them.

/** The HTML pattern of a secret reference: a lowercase, hyphen-separated name with an optional `store:` prefix. */
export const SECRET_REF_PATTERN = "([a-z0-9]+(-[a-z0-9]+)*:)?[a-z0-9]+(-[a-z0-9]+)*";

/** secret-ref-input.md's props. */
export interface SecretRefInputProps {
  readonly id: string;
  readonly name?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  /** The id of the error text (aria-describedby, after the help). */
  readonly describedBy?: string;
  readonly class?: string;
}

/** secret-ref-input.md: a text field for the NAME of a secret (never its value), with the pattern check and help. */
export function SecretRefInput(p: SecretRefInputProps): Html {
  return withContext((cx) =>
    h(
      "div",
      { class: cls("flex flex-col gap-2", p.class) },
      h("input", {
        type: "text",
        class: `${INPUT_CLASSES} font-mono`,
        id: id(p.id),
        name: p.name ? p.name : undefined,
        value: p.value ? p.value : undefined,
        placeholder: orDefault(p.placeholder, cx.messages.t("kit.secretref.placeholder")),
        pattern: SECRET_REF_PATTERN,
        title: cx.messages.t("kit.secretref.title"),
        autocomplete: "off",
        autocapitalize: "off",
        spellcheck: "false",
        required: p.required === true,
        disabled: p.disabled === true,
        "aria-invalid": p.invalid ? "true" : undefined,
        "aria-describedby": `${id(p.id)}-help ${p.describedBy ?? ""}`.trim(),
      }),
      h(
        "p",
        { id: `${id(p.id)}-help`, class: FIELD_DESC_CLASSES },
        htmlMessage(cx, "kit.secretref.help", {
          example: "<code>billing-api-key</code>",
          vaultExample: "<code>vault:billing-api-key</code>",
        }),
      ),
    ),
  );
}
