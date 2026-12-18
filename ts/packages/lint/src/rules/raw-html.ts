import ts from "typescript";
import type { Rule } from "../rule.ts";

/**
 * The server-rendered UI's one unescaped path (contract section 3 rule 7) is `raw` of `@seroni/views`. Every call
 * outside the package that defines it is reported, so each one is either taken out or accepted, with its reason,
 * by a `// seroni-lint-ignore raw-html: <why the markup is trusted>` that a reviewer reads.
 */
export const rawHtml: Rule = {
  name: "raw-html",
  summary: "Markup written unescaped with raw() of @seroni/views; user data there is cross-site scripting.",
  check(node, { meaning: m, package: pkg, report }) {
    if (!ts.isCallExpression(node) || pkg === "@seroni/views") return;
    if (!m.names(node.expression, "@seroni/views", "", ["raw"])) return;
    report(node, "raw() writes its text unescaped: build the markup with h(), or accept this call with the reason the text is trusted");
  },
};
