import ts from "typescript";
import { isFunctionNode, unwrap, walk, type FunctionNode, type Meaning } from "../meaning.ts";
import type { Rule } from "../rule.ts";

const STEPS = ["validate", "authorize", "load", "whenMissing", "authorizeLoaded", "execute"];

/** What a function is for, when it must not write: a step of a use case or an HTTP handler. */
function roleOf(m: Meaning, fn: FunctionNode): string | undefined {
  const named = ts.isMethodDeclaration(fn) ? fn : ts.isPropertyAssignment(fn.parent) ? fn.parent : undefined;
  if (named !== undefined && ts.isIdentifier(named.name) && STEPS.includes(named.name.text) && isUseCase(m, named.parent)) {
    return `${named.name.text} of a use case`;
  }
  const parameters = [m.checker.getSignatureFromDeclaration(fn), contextualSignature(m, fn)].flatMap((s) => s?.parameters ?? []);
  const handles = parameters.some((p) => {
    const type = m.checker.getTypeOfSymbolAtLocation(p, fn);
    return m.isType(type, "@seroni/http", "HandlerContext") || m.isType(type, "@seroni/openapi", "HandlerInput");
  });
  return handles ? "an HTTP handler" : undefined;
}

function contextualSignature(m: Meaning, fn: FunctionNode): ts.Signature | undefined {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return undefined;
  return m.checker.getContextualType(fn)?.getNonNullableType().getCallSignatures()[0];
}

function isUseCase(m: Meaning, holder: ts.Node): boolean {
  if (ts.isObjectLiteralExpression(holder)) {
    const type = m.checker.getContextualType(holder);
    return type !== undefined && m.isType(type, "@seroni/usecase", "UseCase");
  }
  if (!ts.isClassLike(holder)) return false;
  return (holder.heritageClauses ?? []).some((h) => h.types.some((t) => m.isType(m.typeOf(t), "@seroni/usecase", "UseCase")));
}

/** The write a call makes, or undefined. */
function writeOf(m: Meaning, call: ts.CallExpression): string | undefined {
  const callee = unwrap(call.expression);
  for (const d of m.declaredAs(callee)) {
    if (d.package === "@seroni/db" && ["Db", "Tx", "SqlExecutor", "SqlClient"].includes(d.owner) && ["execute", "execSimple", "begin", "transaction"].includes(d.name)) {
      return `${d.owner}.${d.name}`;
    }
    if (d.package === "@seroni/db" && (d.name === "withTransaction" || d.name === "openTx")) return d.name;
    if (d.package === "@seroni/usecase" && d.owner === "Repository" && ["insert", "update", "delete"].includes(d.name)) return `Repository.${d.name}`;
    if (d.package === "@seroni/usecase" && d.owner === "Appender" && d.name === "append") return "Appender.append";
    if (d.package === "kysely" && ["insertInto", "updateTable", "deleteFrom", "replaceInto", "mergeInto"].includes(d.name)) return `Kysely ${d.name}`;
  }
  return isWritingQuery(m, callee) ? `the query ${callee.getText()}` : undefined;
}

/** A query of `defineQueries` whose spec says `exec` or `execRows`; the bound function is declared by that spec. */
function isWritingQuery(m: Meaning, callee: ts.Expression): boolean {
  const symbol = ts.isPropertyAccessExpression(callee) ? m.symbolAt(callee.name) : undefined;
  return (symbol?.declarations ?? []).some((d) => {
    const spec = m.typeOf(d);
    const kind = spec.getProperty("kind");
    if (kind === undefined || spec.getProperty("sql") === undefined) return false;
    const value = m.checker.getTypeOfSymbolAtLocation(kind, d);
    return value.isStringLiteral() && (value.value === "exec" || value.value === "execRows");
  });
}

export const writeBoundary: Rule = {
  name: "write-boundary",
  summary: "A write or a transaction in an HTTP handler or in a step of a use case; a write belongs in the plan that execute returns.",
  check(node, { meaning: m, report }) {
    if (!isFunctionNode(node)) return;
    const role = roleOf(m, node);
    if (role === undefined) return;
    walk(node.body, (inner) => {
      if (isFunctionNode(inner) && roleOf(m, inner) !== undefined) return false;
      if (!ts.isCallExpression(inner)) return true;
      const write = writeOf(m, inner);
      if (write !== undefined) {
        const instead = role === "an HTTP handler" ? "run a use case" : "put the write in the plan";
        report(inner, `${role} calls ${write}; ${instead}, so the write, its event and its audit row commit together`);
      }
      return true;
    });
  },
};
