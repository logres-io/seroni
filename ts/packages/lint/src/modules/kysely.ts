// The tables that Kysely's table calls name (contract section 4): no SQL text holds them. Read from the syntax
// alone, so a same-named method of another object is read too; a name counts only when it is an owned table.
import ts from "typescript";

/** A table named to a query builder. */
export interface TableMention {
  readonly table: string;
  readonly write: boolean;
  readonly line: number;
}

/** Kysely's methods (0.28) whose first argument names tables, and whether they write them. */
const TABLE_CALLS: ReadonlyMap<string, boolean> = new Map([
  ["insertInto", true],
  ["replaceInto", true],
  ["updateTable", true],
  ["deleteFrom", true],
  ["mergeInto", true],
  ["selectFrom", false],
  ["from", false], // of an update
  ["using", false], // of a delete or a merge
  ["innerJoin", false],
  ["leftJoin", false],
  ["rightJoin", false],
  ["fullJoin", false],
  ["crossJoin", false],
  ["innerJoinLateral", false],
  ["leftJoinLateral", false],
  ["crossJoinLateral", false],
  ["crossApply", false],
  ["outerApply", false],
]);

/** `Array.from("…")` and its like name no table. */
const NOT_A_BUILDER = /^(Array|Buffer|\w+Array)$/;

/** The string literals of an argument: one, or an array of them. */
function literalsOf(node: ts.Expression): ts.StringLiteralLike[] {
  if (ts.isStringLiteralLike(node)) return [node];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(literalsOf);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return literalsOf(node.expression);
  return [];
}

/** `schema.table as alias` names `table`. */
const tableOf = (text: string): string => (text.trim().split(/\s+as\s+/i)[0] ?? "").split(".").at(-1) ?? "";

/** The tables a file names to Kysely. A name its `.with(…)` defines is no table where it is read. */
export function tableMentions(source: ts.SourceFile): TableMention[] {
  const mentions: TableMention[] = [];
  const defined = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const first = node.arguments[0];
      const write = TABLE_CALLS.get(method);
      if (first !== undefined && (method === "with" || method === "withRecursive")) {
        // the name may list its columns: "name(a, b)"
        for (const name of literalsOf(first)) defined.add(name.text.split("(")[0]!.trim());
      } else if (first !== undefined && write !== undefined) {
        const receiver = node.expression.expression;
        if (!(method === "from" && ts.isIdentifier(receiver) && NOT_A_BUILDER.test(receiver.text))) {
          for (const name of literalsOf(first)) {
            const line = source.getLineAndCharacterOfPosition(name.getStart(source)).line + 1;
            mentions.push({ table: tableOf(name.text), write, line });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return mentions.filter((m) => m.write || !defined.has(m.table));
}
