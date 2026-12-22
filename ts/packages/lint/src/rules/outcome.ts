import ts from "typescript";
import { unwrap, type Meaning } from "../meaning.ts";
import type { Rule } from "../rule.ts";

function isPromise(type: ts.Type): boolean {
  return type.isUnion() ? type.types.some(isPromise) : type.symbol?.name === "Promise" || type.symbol?.name === "PromiseLike";
}

/** A `Result`, however its two halves are spelled, or the `undefined` of an optional call instead of one. */
function isResult(m: Meaning, called: ts.Type): boolean {
  const type = m.checker.getNonNullableType(called);
  if (type.aliasSymbol?.name === "Result" && m.isType(type, "@seroni/core", "Result")) return true;
  return type.isUnion() && type.types.length > 1 && type.types.every((t) => m.isType(t, "@seroni/core", "Ok") || m.isType(t, "@seroni/core", "Err")) && type.types.some((t) => m.isType(t, "@seroni/core", "Err"));
}

export const handledOutcome: Rule = {
  name: "handled-outcome",
  summary: "A promise nobody waits for, whose failure ends the process, or a Result nobody looks at, whose failure is lost.",
  check(node, { meaning: m, report }) {
    if (!ts.isExpressionStatement(node)) return;
    for (const e of outcomes(node.expression)) checkOne(e, m, report);
  },
};

/** The calls whose value the statement drops: itself, or what a condition in it chooses. */
function outcomes(expression: ts.Expression): readonly (ts.CallExpression | ts.AwaitExpression)[] {
  const e = unwrap(expression);
  if (ts.isCallExpression(e) || ts.isAwaitExpression(e)) return [e];
  if (ts.isConditionalExpression(e)) return [...outcomes(e.whenTrue), ...outcomes(e.whenFalse)];
  const chooses = [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken];
  return ts.isBinaryExpression(e) && chooses.includes(e.operatorToken.kind) ? outcomes(e.right) : [];
}

function checkOne(e: ts.CallExpression | ts.AwaitExpression, m: Meaning, report: (at: ts.Node, message: string) => void): void {
  // a rollback that fails leaves nothing to do: the server ends the transaction with the connection
  const call = ts.isAwaitExpression(e) ? unwrap(e.expression) : e;
  if (ts.isCallExpression(call) && m.declaredAs(call.expression).some((d) => d.name === "rollback")) return;
  const type = m.typeOf(e);
  if (isResult(m, type)) report(e, "the Result is not looked at, so a failure is lost; handle it, or write void before it when it does not matter");
  if (isPromise(type) && !handlesRejection(e)) {
    report(e, "the promise is not awaited: its failure is an unhandled rejection, which ends the process; await it, or add catch");
  }
}

function handlesRejection(e: ts.Expression): boolean {
  if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return false;
  const { name, expression } = e.expression;
  if (name.text === "finally") return handlesRejection(expression);
  return (name.text === "catch" && e.arguments.length > 0) || (name.text === "then" && e.arguments.length > 1);
}
