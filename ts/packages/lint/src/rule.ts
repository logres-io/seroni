import type ts from "typescript";
import type { Meaning } from "./meaning.ts";

export interface RuleContext {
  readonly meaning: Meaning;
  /** The package the file belongs to. */
  readonly package: string;
  report(node: ts.Node, message: string): void;
}

export interface Rule {
  readonly name: string;
  /** What it keeps out, in a sentence. */
  readonly summary: string;
  /** Called with every node of every source file that is not a test. */
  check(node: ts.Node, context: RuleContext): void;
}
