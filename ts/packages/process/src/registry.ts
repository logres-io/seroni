import { err, ok, type Result } from "@seroni/core";
import type { DefinitionsCatalog, ProcessDef } from "@seroni/logres";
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

/** The catalog entry the platform keeps for a manager: its diagram, tagged `process-manager`. */
export function processCatalogEntry(def: ProcessDefinition): ProcessDef {
  const tags = ["process-manager"];
  if (def.scenarioCode !== "") tags.push(`scenario:${def.scenarioCode}`);
  return {
    code: def.code,
    name: def.name,
    ...(def.description !== "" ? { description: def.description } : {}),
    body: def.mermaid,
    diagramType: "mermaid",
    tags,
  };
}

/**
 * Adds every registered manager's diagram to the catalog's `processes`, so the next definitions sync
 * publishes it. A code the catalog already lists is left as it is. Returns a new catalog.
 */
export function declareProcessManagers(
  catalog: DefinitionsCatalog,
  registry: ProcessRegistry,
): DefinitionsCatalog {
  const processes = [...(catalog.processes ?? [])];
  const known = new Set(processes.map((p) => p.code));
  for (const def of registry.definitions()) {
    if (known.has(def.code)) continue;
    processes.push(processCatalogEntry(def));
  }
  return { ...catalog, processes };
}
