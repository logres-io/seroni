import * as core from "@seroni/core";
import ts from "typescript";
import { unwrap } from "../meaning.ts";
import type { Rule } from "../rule.ts";

type Parser = (raw: unknown) => core.Result<unknown, { readonly message: string }>;

/** `ClientId.parse` for `ClientId.of`: the constants of core that hold both. */
function parserOf(owner: string): Parser | undefined {
  const holder = (core as Readonly<Record<string, unknown>>)[owner];
  if (typeof holder !== "object" || holder === null || !("parse" in holder) || !("of" in holder)) return undefined;
  return typeof holder.parse === "function" ? (holder.parse as Parser) : undefined;
}

export const literalOf: Rule = {
  name: "literal-of",
  summary: "ClientId.of and the like with a text known only at run time, which throws, or with a malformed one.",
  check(node, { meaning: m, package: pkg, report }) {
    if (!ts.isCallExpression(node) || node.arguments.length !== 1 || pkg === "@seroni/core") return;
    const of = m.declaredAs(node.expression).find((d) => d.package === "@seroni/core" && d.name === "of");
    const parse = of === undefined ? undefined : parserOf(of.owner);
    const argument = node.arguments[0];
    if (of === undefined || parse === undefined || argument === undefined) return;
    // a generated id is well formed
    const made = unwrap(argument);
    if (ts.isCallExpression(made) && m.names(made.expression, "@seroni/core", "Ids", ["next", "generate"])) return;
    const type = m.typeOf(argument);
    const literals = type.isUnion() ? type.types : [type];
    for (const t of literals) {
      if (!t.isStringLiteral()) {
        report(argument, `${of.owner}.of throws on a malformed value and takes a literal; use ${of.owner}.parse for a value known only at run time`);
        return;
      }
      const parsed = parse(t.value);
      if (!parsed.ok) report(argument, `${of.owner}.of("${t.value}") throws: ${parsed.error.message}`);
    }
  },
};
