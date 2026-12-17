import { err, ok, type Result } from "@seroni/core";
import type { ProcessDefinition } from "./spec.ts";
import { compareCodePoints } from "./text.ts";

/** The process managers one service declares and answers for. */
export class ProcessRegistry {
  readonly #defs = new Map<string, ProcessDefinition>();

  /** Refuses a second manager under the same code. */
  register(def: ProcessDefinition): Result<void, string> {
    if (this.#defs.has(def.code)) return err(`duplicate process manager "${def.code}"`);
    this.#defs.set(def.code, def);
    return ok(undefined);
  }

  get(code: string): ProcessDefinition | undefined {
    return this.#defs.get(code);
  }

  /** In code point order of the code. */
  definitions(): readonly ProcessDefinition[] {
    return [...this.#defs.values()].sort((a, b) => compareCodePoints(a.code, b.code));
  }
}
