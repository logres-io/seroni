import { h, withContext, type Html } from "@seroni/views";
import { iconHref } from "./kit.ts";

/** A Lucide icon from the kit's sprite (_conventions.md, Icons). */
export interface IconProps {
  /** The icon's name without the `i-` prefix (`"x"`, `"search"`). */
  readonly name: string;
  /** Added to the `<svg>` (size utilities, colours). */
  readonly class?: string;
  /** Makes the icon meaningful: `role="img"` and `aria-label`, instead of `aria-hidden="true"`. */
  readonly label?: string;
}

/** `<svg width="1em" height="1em"><use href="{sprite}#i-{name}"></use></svg>`. */
export function Icon(p: IconProps): Html {
  const labelled = p.label !== undefined && p.label !== "";
  return withContext((cx) =>
    h(
      "svg",
      {
        width: "1em",
        height: "1em",
        class: p.class === "" ? undefined : p.class,
        role: labelled ? "img" : undefined,
        "aria-label": labelled ? p.label : undefined,
        "aria-hidden": labelled ? undefined : "true",
      },
      h("use", { href: iconHref(cx, p.name) }),
    ),
  );
}
