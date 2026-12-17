import ts from "typescript";
import { isFunctionNode, unwrap, walk, type FunctionNode, type Meaning } from "../meaning.ts";
import type { Rule } from "../rule.ts";

const global = (d: { readonly package: string }): boolean => ["typescript", "@types/node", "bun-types", "@types/bun"].includes(d.package);

/** The call that reads the machine's clock, or undefined. */
function clockRead(m: Meaning, node: ts.Node): string | undefined {
  if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
    const e = unwrap(node.expression);
    const isDate = ts.isIdentifier(e) && e.text === "Date" && m.declaredAs(e).some(global);
    if (isDate && ts.isNewExpression(node) && (node.arguments ?? []).length === 0) return "new Date()";
    if (isDate && ts.isCallExpression(node)) return "Date()";
    if (ts.isPropertyAccessExpression(e) && e.name.text === "now" && m.declaredAs(e).some((d) => global(d) && /^(Date|Performance)/.test(d.owner))) {
      return `${e.getText()}()`;
    }
  }
  return undefined;
}

function randomCall(m: Meaning, node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const random = m.declaredAs(node.expression).some(
    (d) => global(d) && ((d.owner === "Math" && d.name === "random") || /^(randomUUID|randomUUIDv7|randomBytes|randomInt|randomFill|randomFillSync|getRandomValues)$/.test(d.name)),
  );
  return random ? `${node.expression.getText()}()` : undefined;
}

export const injectedClock: Rule = {
  name: "injected-clock",
  summary: "The machine's clock; time comes from the injected Clock, so that a test can set it.",
  check(node, { meaning, report }) {
    const read = clockRead(meaning, node);
    if (read !== undefined) report(node, `${read} reads the machine's clock; use the injected Clock (boot.clock)`);
  },
};

const HANDED: Readonly<Record<string, readonly string[]>> = {
  WorkflowBuilder: ["txState", "externalState", "waitState"],
  WaitBuilder: ["onSignal", "timeout", "timeoutAt"],
  WorkflowKind: ["define"],
};

export const workflowDeterminism: Rule = {
  name: "workflow-determinism",
  summary: "The machine's clock or a random value in a workflow handler, also in a function of the project that it calls.",
  check(node, { meaning: m, report }) {
    if (!ts.isCallExpression(node)) return;
    const builds = m.declaredAs(node.expression).some((d) => d.package === "@seroni/workflow" && HANDED[d.owner]?.includes(d.name) === true);
    if (!builds) return;
    const seen = new Set<FunctionNode>();
    const follow = (fn: FunctionNode | undefined, via: string): void => {
      if (fn === undefined || seen.has(fn)) return;
      seen.add(fn);
      walk(fn.body, (inner) => {
        const clock = clockRead(m, inner);
        const random = randomCall(m, inner);
        if (clock !== undefined) report(inner, `${clock} in a workflow handler${via}; use the state's now, the injected clock`);
        if (random !== undefined) report(inner, `${random} in a workflow handler${via}: a retry would get another value; make it when the run starts and keep it in the data`);
        if (ts.isCallExpression(inner)) follow(m.functionOf(inner.expression), via === "" ? ` (called from ${node.expression.getText().split(".").pop()})` : via);
      });
    };
    for (const argument of node.arguments) if (!isInline(argument) || isFunctionNode(argument)) follow(m.functionOf(argument), "");
  },
};

const isInline = (e: ts.Expression): boolean => ts.isObjectLiteralExpression(e) || ts.isStringLiteralLike(e) || ts.isNumericLiteral(e);
