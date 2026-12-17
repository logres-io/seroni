import ts from "typescript";
import { walk, type Meaning } from "../meaning.ts";
import type { Rule } from "../rule.ts";

const TX_PARAMETER = 0;
const CHECK_PARAMETER = 3;

function isRepository(m: Meaning, holder: ts.Node): boolean {
  if (ts.isObjectLiteralExpression(holder)) {
    const type = m.checker.getContextualType(holder);
    return type !== undefined && m.isType(type, "@seroni/usecase", "Repository");
  }
  if (!ts.isClassLike(holder)) return false;
  return (holder.heritageClauses ?? []).some((h) => h.types.some((t) => m.isType(m.typeOf(t), "@seroni/usecase", "Repository")));
}

export const versionCheck: Rule = {
  name: "version-check",
  summary: "An update or delete of a Repository that does not use its VersionCheck; two people would overwrite each other's change.",
  check(node, { meaning: m, report }) {
    const member = ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isPropertyDeclaration(node);
    if (!member || !ts.isIdentifier(node.name) || !["update", "delete"].includes(node.name.text) || !isRepository(m, node.parent)) return;
    const fn = m.functionOf(node);
    if (fn === undefined) return;
    // one that never touches its transaction refuses the change and stores nothing
    const tx = fn.parameters[TX_PARAMETER];
    if (tx === undefined || !isRead(m, tx.name, fn.body)) return;
    // TypeScript lets a function take fewer parameters than its type, so a forgotten check compiles
    const parameter = fn.parameters[CHECK_PARAMETER];
    if (parameter === undefined || !isRead(m, parameter.name, fn.body)) {
      report(node.name, `${node.name.text} does not use its VersionCheck; put "version = expected" in the WHERE and store next`);
    }
  },
};

function isRead(m: Meaning, name: ts.BindingName, body: ts.Node): boolean {
  if (!ts.isIdentifier(name)) return name.elements.some((e) => ts.isBindingElement(e) && isRead(m, e.name, body));
  const symbol = m.checker.getSymbolAtLocation(name);
  let found = false;
  walk(body, (n) => {
    if (ts.isIdentifier(n) && n.text === name.text && m.symbolAt(n) === symbol && !ts.isVoidExpression(n.parent)) found = true;
    return !found;
  });
  return found;
}
