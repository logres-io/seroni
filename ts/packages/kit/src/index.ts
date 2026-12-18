/**
 * The UI kit (ui-kit/components/*.md) as typed component functions over `@seroni/views`: each builds the spec's
 * markup with `h()`, escaping every text and attribute value; an unknown variant or size is refused.
 *
 * ```ts
 * Button({ variant: "outline", size: "sm", icon: "plus" }, "New order")
 * ```
 */
export * from "./kit.ts";
export * from "./icon.ts";
export * from "./button.ts";
