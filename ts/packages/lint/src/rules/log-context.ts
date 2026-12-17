import ts from "typescript";
import { isFunctionNode, type FunctionNode, type Meaning } from "../meaning.ts";
import type { Rule } from "../rule.ts";

const CONTEXT_ARGUMENT = 2;

/** How the Context in scope is written at the call: `ctx`, or `input.ctx`. */
function contextInScope(m: Meaning, from: ts.Node): string | undefined {
  for (let n: ts.Node | undefined = from.parent; n !== undefined; n = n.parent) {
    if (!isFunctionNode(n)) continue;
    const found = contextOf(m, n);
    if (found !== undefined) return found;
  }
  return undefined;
}

const isContext = (m: Meaning, type: ts.Type): boolean => !type.isUnion() && m.isType(type, "@seroni/core", "Context");

function contextOf(m: Meaning, fn: FunctionNode): string | undefined {
  const inName = (name: ts.BindingName): string | undefined => {
    if (!ts.isIdentifier(name)) {
      for (const e of name.elements) {
        const found = ts.isBindingElement(e) ? inName(e.name) : undefined;
        if (found !== undefined) return found;
      }
      return undefined;
    }
    const type = m.typeOf(name);
    if (isContext(m, type)) return name.text;
    const member = type.getProperty("ctx");
    return member !== undefined && isContext(m, m.checker.getTypeOfSymbolAtLocation(member, name)) ? `${name.text}.ctx` : undefined;
  };
  for (const p of fn.parameters) {
    const found = inName(p.name);
    if (found !== undefined) return found;
  }
  return undefined;
}

export const logContext: Rule = {
  name: "log-context",
  summary: "A log record without the Context at hand; it would lack the client, the correlation id and the principal.",
  check(node, { meaning: m, report }) {
    if (!ts.isCallExpression(node) || node.arguments.length > CONTEXT_ARGUMENT) return;
    if (!m.names(node.expression, "@seroni/core", "Logger", ["debug", "info", "warn", "error"])) return;
    const context = contextInScope(m, node);
    if (context !== undefined) report(node, `give the log record its Context: pass ${context} as the third argument`);
  },
};
