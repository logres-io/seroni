import ts from "typescript";
import { unwrap, type Meaning } from "../meaning.ts";
import type { Rule } from "../rule.ts";

const TEXT_METHODS = new Set(["trim", "trimStart", "trimEnd", "slice", "substring", "concat", "replace", "replaceAll", "toLowerCase", "toUpperCase", "padStart", "padEnd", "toString", "normalize"]);

/** Follows a revealed secret through text, objects and locals, and not into a function it is passed to: a hash is no secret. */
function secretIn(m: Meaning, expression: ts.Expression, seen = new Set<ts.Node>()): string | undefined {
  const e = unwrap(expression);
  if (seen.has(e)) return undefined;
  seen.add(e);
  const first = (parts: readonly (ts.Expression | undefined)[]): string | undefined => {
    for (const p of parts) {
      const found = p === undefined ? undefined : secretIn(m, p, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  if (ts.isCallExpression(e)) {
    const callee = unwrap(e.expression);
    if (m.names(callee, "@seroni/core", "Secret", ["reveal"])) return "a revealed Secret";
    if (m.names(callee, "@seroni/protect", "ProtectedValue", ["reveal"])) return "a revealed ProtectedValue";
    if (m.names(callee, "@seroni/doclinks", "DocumentLink", ["url"])) return "the URL of a DocumentLink";
    if (ts.isPropertyAccessExpression(callee)) {
      if (TEXT_METHODS.has(callee.name.text)) return first([callee.expression, ...e.arguments]);
      if (callee.name.text === "join") return first([callee.expression]);
      if (callee.name.text === "stringify" && callee.expression.getText() === "JSON") return first(e.arguments);
    }
    return ts.isIdentifier(callee) && (callee.text === "String" || callee.text === "encodeURIComponent") ? first(e.arguments) : undefined;
  }
  if (ts.isAwaitExpression(e)) return first([e.expression]);
  if (ts.isTemplateExpression(e)) return first(e.templateSpans.map((s) => s.expression));
  if (ts.isConditionalExpression(e)) return first([e.whenTrue, e.whenFalse]);
  if (ts.isArrayLiteralExpression(e)) return first(e.elements);
  if (ts.isSpreadElement(e)) return first([e.expression]);
  if (ts.isBinaryExpression(e)) {
    const { kind } = e.operatorToken;
    const k = ts.SyntaxKind;
    return [k.PlusToken, k.BarBarToken, k.QuestionQuestionToken, k.AmpersandAmpersandToken, k.CommaToken].includes(kind) ? first([e.left, e.right]) : undefined;
  }
  if (ts.isObjectLiteralExpression(e)) {
    return first(
      e.properties.map((p) =>
        ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : undefined,
      ),
    );
  }
  if (ts.isPropertyAccessExpression(e) || ts.isIdentifier(e)) {
    if (m.names(e, "@seroni/objectstore", "SignedUrl", ["url"])) return "a signed URL";
    const from = m.symbolAt(ts.isIdentifier(e) ? e : e.name)?.valueDeclaration;
    if (from !== undefined && ts.isBindingElement(from) && ts.isObjectBindingPattern(from.parent)) return boundSecret(m, from);
    const value = from !== undefined && (ts.isVariableDeclaration(from) || ts.isPropertyAssignment(from)) ? from.initializer : undefined;
    return first([value]);
  }
  return undefined;
}

/** `const { url } = signed` reads the same member as `signed.url`. */
function boundSecret(m: Meaning, element: ts.BindingElement): string | undefined {
  const name = element.propertyName ?? element.name;
  if (!ts.isIdentifier(name) || name.text !== "url") return undefined;
  return m.isType(m.typeOf(element.parent), "@seroni/objectstore", "SignedUrl") ? "a signed URL" : undefined;
}

/** Where a call or a `new` writes what it is given, when that is a place for people to read. */
function sinkOf(m: Meaning, node: ts.CallExpression | ts.NewExpression): string | undefined {
  if (ts.isCallExpression(node)) {
    const callee = unwrap(node.expression);
    if (m.declaredAs(callee).some((d) => d.package === "@seroni/core" && (d.owner === "Logger" || d.owner === "MemoryLogger"))) return "a log record";
    if (ts.isPropertyAccessExpression(callee) && callee.expression.getText() === "console") return "the console";
    if (m.declaredAs(callee).some((d) => /Span$/.test(d.owner) && /^(setAttributes?|addEvent|setStatus|setError|recordError)$/.test(d.name))) return "a trace span";
    if (m.names(callee, "@seroni/core", "", ["err"])) return "an error";
  }
  return isError(m, m.typeOf(node)) ? "an error" : undefined;
}

function isError(m: Meaning, type: ts.Type): boolean {
  if (["@seroni/core", "@seroni/usecase", "@seroni/db"].some((p) => ["ServiceError", "UseCaseError", "FieldError", "DbError"].some((n) => m.isType(type, p, n)))) return true;
  return type.symbol?.name === "Error" || (type.isClassOrInterface() && m.checker.getBaseTypes(type).some((t) => isError(m, t)));
}

export const secretSink: Rule = {
  name: "secret-sink",
  summary: "A revealed secret, a revealed protected value or a signed URL in a log record, an error, a trace span or the audit data.",
  check(node, { meaning: m, report }) {
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
    if (ts.isCallExpression(node) && m.names(node.expression, "@seroni/usecase", "", ["auditCommand"])) {
      node.arguments.forEach((a) => checkAuditPolicy(m, a, report));
      return;
    }
    const args = node.arguments ?? [];
    // what is in hand is looked at before the sink: most calls carry no secret
    for (const argument of args) {
      const secret = secretIn(m, argument);
      const sink = secret === undefined ? undefined : sinkOf(m, node);
      if (sink !== undefined) report(argument, `${secret} reaches ${sink}; leave it out, or name the record by its id`);
    }
  },
};

function checkAuditPolicy(m: Meaning, policy: ts.Expression, report: (node: ts.Node, message: string) => void): void {
  const object = unwrap(policy);
  if (!ts.isObjectLiteralExpression(object)) return;
  for (const p of object.properties) {
    const fn = m.functionOf(p);
    if (fn === undefined) continue;
    const results: ts.Expression[] = ts.isBlock(fn.body) ? [] : [fn.body as ts.Expression];
    const collect = (n: ts.Node): void => {
      if (ts.isReturnStatement(n) && n.expression !== undefined) results.push(n.expression);
      if (!ts.isFunctionLike(n)) ts.forEachChild(n, collect);
    };
    ts.forEachChild(fn.body, collect);
    for (const r of results) {
      const secret = secretIn(m, r);
      if (secret !== undefined) report(r, `${secret} reaches the audit data; give the field the rule "omit"`);
    }
  }
}
