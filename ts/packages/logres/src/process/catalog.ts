import type { ProcessDefinition, ProcessRegistry } from "@seroni/process";
import type { DefinitionsCatalog, ProcessDef } from "../definitions.ts";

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
