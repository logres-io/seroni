// What the check reads in SQL (docs/contracts/module-boundaries.md section 4). It is not a parser: it follows the
// words that introduce a table. conformance/modules/sql.json is its vector.

/** One mention of a table in SQL. */
export interface TableUse {
  readonly table: string;
  readonly write: boolean;
  /** Counted from 1, in the text given. */
  readonly line: number;
}

interface Token {
  /** A word in lower case, a quoted identifier as written, or one character. */
  readonly text: string;
  readonly word: boolean;
  readonly line: number;
}

const SPACE = /\p{White_Space}/u;
const LETTER = /[_\p{L}]/u;
const IN_WORD = /[_$\p{L}\p{Nd}]/u;

/** Splits SQL into words and single characters, leaving out comments and string literals. */
function lex(sql: string): Token[] {
  const out: Token[] = [];
  const rs = Array.from(sql);
  const at = (i: number): string => rs[i] ?? "";
  let line = 1;
  for (let i = 0; i < rs.length; ) {
    const r = at(i);
    if (r === "\n") {
      line++;
      i++;
    } else if (SPACE.test(r)) {
      i++;
    } else if (r === "-" && at(i + 1) === "-") {
      while (i < rs.length && at(i) !== "\n") i++;
    } else if (r === "/" && at(i + 1) === "*") {
      let depth = 0;
      while (i < rs.length) {
        if (at(i) === "/" && at(i + 1) === "*") {
          depth++;
          i++;
        } else if (at(i) === "*" && at(i + 1) === "/") {
          depth--;
          i++;
        } else if (at(i) === "\n") {
          line++;
        }
        i++;
        if (depth === 0) break;
      }
    } else if (r === "'") {
      i++;
      while (i < rs.length) {
        if (at(i) === "\n") line++;
        if (at(i) === "'") {
          i++;
          if (at(i) !== "'") break; // '' is a quote inside the string
        }
        i++;
      }
    } else if (r === '"') {
      let end = i + 1;
      while (end < rs.length && at(end) !== '"') end++;
      out.push({ text: rs.slice(i + 1, end).join(""), word: true, line });
      i = end + 1;
    } else if (LETTER.test(r)) {
      let end = i;
      while (end < rs.length && IN_WORD.test(at(end))) end++;
      out.push({ text: rs.slice(i, end).join("").toLowerCase(), word: true, line });
      i = end;
    } else {
      out.push({ text: r, word: false, line });
      i++;
    }
  }
  return out;
}

/** The words that close a FROM list, after which a comma no longer names a table. */
const ENDS_FROM: ReadonlySet<string> = new Set([
  "where", "group", "order", "having", "window", "limit", "offset", "fetch", "for", "union", "intersect", "except",
  "set", "returning", "select", "values", "when",
]);

/** The words before an UPDATE that is a row lock, an upsert, a merge branch or a constraint. */
const NOT_AN_UPDATE: ReadonlySet<string> = new Set(["for", "do", "key", "then", "on"]);

const STATEMENTS: ReadonlySet<string> = new Set(["select", "insert", "update", "delete", "with", "merge", "truncate", "lock", "copy"]);

/** Whether a string of the source is read as a statement: its first word says so. */
export function isStatement(text: string): boolean {
  const tokens = lex(text);
  return tokens.length >= 3 && STATEMENTS.has(tokens[0]?.text ?? "");
}

/** The name a WITH clause defines when `toks[i]` is the last token before its AS, or `""`. */
function cteName(toks: readonly Token[], i: number): string {
  if (toks[i]?.text === ")") {
    while (i > 0 && toks[i]?.text !== "(") i--;
    i--;
  }
  const name = toks[i];
  if (i < 1 || name === undefined || !name.word) return "";
  const prev = toks[i - 1]?.text;
  return prev === "with" || prev === "recursive" || prev === "," ? name.text : "";
}

/**
 * The tables of `known` that the statements in `sql` name where a table stands: after FROM, JOIN, USING, INTO and
 * UPDATE, and after the commas of a FROM list, without the names a WITH clause defines. Any other name is ignored,
 * so a framework's table or a set-returning function gives nothing.
 */
export function tableUses(sql: string, known: { has(table: string): boolean }): TableUse[] {
  const out: TableUse[] = [];
  const toks = lex(sql);
  const at = (i: number): string => toks[i]?.text ?? "";
  let ctes = new Set<string>();
  let inFrom: boolean[] = [false];
  let expect = false;
  let write = false;
  const from = (value: boolean): void => {
    inFrom[inFrom.length - 1] = value;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (!t.word) {
      if (t.text === ";") {
        ctes = new Set();
        inFrom = [false];
        expect = false;
      } else if (t.text === "(") {
        // "FROM (a JOIN b ...)" goes on naming tables inside the parenthesis
        inFrom.push(expect);
        if (at(i + 1) === "select" || at(i + 1) === "with" || at(i + 1) === "values") expect = false;
      } else if (t.text === ")") {
        if (inFrom.length > 1) inFrom.pop();
        expect = false;
      } else if (t.text === ",") {
        expect = inFrom[inFrom.length - 1] ?? false;
        write = false;
      }
      continue;
    }
    if (expect) {
      if (t.text === "only" || t.text === "lateral" || t.text === "table") continue;
      expect = false;
      let name = t.text;
      if (at(i + 1) === "." && i + 2 < toks.length) {
        i += 2; // schema-qualified
        name = at(i);
      }
      if (known.has(name) && (write || (!ctes.has(name) && at(i + 1) !== "("))) out.push({ table: name, write, line: t.line });
      continue;
    }
    switch (t.text) {
      case "from":
        // IS [NOT] DISTINCT FROM compares values
        if (at(i - 1) === "distinct" && (at(i - 2) === "is" || at(i - 2) === "not")) continue;
        expect = true;
        write = at(i - 1) === "delete";
        from(!write);
        break;
      case "join":
        expect = true;
        write = false;
        break;
      case "using":
        // JOIN ... USING (column) names no table
        if (at(i + 1) !== "(" || at(i + 2) === "select") {
          expect = true;
          write = false;
          from(true);
        }
        break;
      case "into":
        expect = at(i - 1) === "insert" || at(i - 1) === "merge";
        write = true;
        break;
      case "update":
        if (!NOT_AN_UPDATE.has(at(i - 1))) {
          expect = true;
          write = true;
        }
        break;
      case "truncate":
        expect = true;
        write = true;
        break;
      case "as": {
        // name AS ( ... ) and name (columns) AS ( ... ) after WITH, or after the comma of one
        let next = i + 1;
        if (at(next) === "not") next++;
        if (at(next) === "materialized") next++;
        if (at(next) === "(" && i > 0) {
          const name = cteName(toks, i - 1);
          if (name !== "") ctes.add(name);
        }
        break;
      }
      default:
        if (ENDS_FROM.has(t.text)) from(false);
    }
  }
  return out;
}

/** Follows one migration: the tables it creates, renames and drops, applied to `owned`. */
export function followMigration(sql: string, owned: Set<string>): void {
  const toks = lex(sql);
  const at = (i: number): string => toks[i]?.text ?? "";
  for (let i = 1; i < toks.length; i++) {
    if (at(i) !== "table") continue;
    // the table named after IF [NOT] EXISTS, ONLY and a schema
    let end = i + 1;
    while (at(end) === "if" || at(end) === "not" || at(end) === "exists" || at(end) === "only") end++;
    if (at(end + 1) === ".") end += 2;
    const table = at(end);
    const verb = at(i - 1);
    if (verb === "create" || verb === "unlogged") {
      if (at(end + 1) === "partition" && at(end + 2) === "of") continue; // a partition is part of its parent
      owned.add(table);
    } else if (verb === "alter") {
      if (at(end + 1) === "rename" && at(end + 2) === "to") {
        owned.delete(table);
        owned.add(at(end + 3));
      }
    } else if (verb === "drop") {
      owned.delete(table);
    }
  }
}
