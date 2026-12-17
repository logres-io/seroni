import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export type FunctionNode = ts.FunctionLikeDeclaration & { readonly body: ts.Node };

/** Where a called or read name is declared: `Secret.reveal` of `@seroni/core`. */
export interface Declared {
  readonly package: string;
  /** The class, interface or constant that holds it; `""` for a name at the top of its module. */
  readonly owner: string;
  readonly name: string;
}

/** Answers what a name in the source means, from the type checker and never from its spelling. */
export class Meaning {
  readonly checker: ts.TypeChecker;
  readonly #packages = new Map<string, string>();

  constructor(checker: ts.TypeChecker) {
    this.checker = checker;
  }

  /** The symbol behind a name, through imports. */
  symbolAt(node: ts.Node): ts.Symbol | undefined {
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? this.checker.getShorthandAssignmentValueSymbol(node.parent)
      : this.checker.getSymbolAtLocation(node);
    return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? this.checker.getAliasedSymbol(symbol) : symbol;
  }

  /** Every declaration of the name that `expression` is or ends with. */
  declaredAs(expression: ts.Expression): readonly Declared[] {
    const e = unwrap(expression);
    const name = ts.isPropertyAccessExpression(e) ? e.name : e;
    if (!ts.isIdentifier(name) && !ts.isPrivateIdentifier(name)) return [];
    const symbol = this.symbolAt(name);
    return (symbol?.declarations ?? []).map((d) => ({
      package: this.packageOf(d.getSourceFile().fileName),
      owner: ownerOf(d),
      name: symbol?.name ?? "",
    }));
  }

  /** True when `expression` names `owner.name` of a package; `names` may list several. */
  names(expression: ts.Expression, pkg: string, owner: string, names: readonly string[]): boolean {
    return this.declaredAs(expression).some((d) => d.package === pkg && d.owner === owner && names.includes(d.name));
  }

  /** True when the type, a member of it when it is a union, or a class it extends is `name` of a package. */
  isType(type: ts.Type, pkg: string, name: string): boolean {
    if (type.isUnionOrIntersection()) return type.types.some((t) => this.isType(t, pkg, name));
    const own = [type.aliasSymbol, type.symbol].some(
      (s) => s?.name === name && (s.declarations ?? []).some((d) => this.packageOf(d.getSourceFile().fileName) === pkg),
    );
    return own || (type.isClassOrInterface() && this.checker.getBaseTypes(type).some((t) => this.isType(t, pkg, name)));
  }

  typeOf(node: ts.Node): ts.Type {
    return this.checker.getTypeAtLocation(node);
  }

  /** The function an expression is: itself, or the one a name in this project's sources stands for. */
  functionOf(expression: ts.Node | undefined): FunctionNode | undefined {
    if (expression === undefined) return undefined;
    const e = ts.isExpression(expression) ? unwrap(expression) : expression;
    if (isFunctionNode(e)) return e;
    if (ts.isVariableDeclaration(e) || ts.isPropertyAssignment(e) || ts.isPropertyDeclaration(e)) return this.functionOf(e.initializer);
    if (ts.isShorthandPropertyAssignment(e)) return this.functionOf(e.name);
    if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e)) return undefined;
    const declaration = this.symbolAt(ts.isIdentifier(e) ? e : e.name)?.valueDeclaration;
    if (declaration === undefined || declaration === expression || declaration.getSourceFile().isDeclarationFile) return undefined;
    return this.functionOf(declaration);
  }

  /** The name in the package.json nearest to a file. */
  packageOf(file: string): string {
    const dir = path.dirname(file);
    const known = this.#packages.get(dir);
    if (known !== undefined) return known;
    const manifest = path.join(dir, "package.json");
    let name: unknown;
    if (existsSync(manifest)) name = (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name;
    // a package.json without a name only sets the module type of its directory
    const found = typeof name === "string" ? name : dir === path.dirname(dir) ? "" : this.packageOf(dir);
    this.#packages.set(dir, found);
    return found;
  }
}

/** The expression without parentheses, `as`, `satisfies` and `!`. */
export function unwrap(e: ts.Expression): ts.Expression {
  const wrapped = ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e);
  return wrapped ? unwrap(e.expression) : e;
}

export function isFunctionNode(node: ts.Node): node is FunctionNode {
  return ts.isFunctionLike(node) && (node as Partial<ts.FunctionLikeDeclaration>).body !== undefined;
}

/** Visits `node` and everything in it; a visitor that returns `false` keeps out of that node. */
export function walk(node: ts.Node, visit: (node: ts.Node) => boolean | void): void {
  if (visit(node) !== false) ts.forEachChild(node, (child) => walk(child, visit));
}

function ownerOf(declaration: ts.Declaration): string {
  for (let n: ts.Node = declaration.parent; !ts.isSourceFile(n) && !ts.isModuleBlock(n); n = n.parent) {
    if (isFunctionNode(n)) return "";
    if (ts.isClassLike(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isVariableDeclaration(n)) {
      return n.name !== undefined && ts.isIdentifier(n.name) ? n.name.text : "";
    }
  }
  return "";
}
