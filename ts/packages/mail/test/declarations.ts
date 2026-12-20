import type { Declarations } from "@seroni/core";

/**
 * The `Declarations` a module's `declare` is given, for a test that declares one module on its own, outside an `App`: a
 * setting is its spec, migrations are dropped, and the four members that need an app to mean anything refuse.
 */
export function standaloneDeclarations(moduleId: string): Declarations {
  const unsupported = (member: string): never => {
    throw new Error(`standaloneDeclarations(${moduleId}): ${member} needs an App; declare the module through App.declare`);
  };
  return {
    moduleId,
    setting: (spec) => ({ key: spec.key, spec }),
    migrations: () => {},
    declarationCommand: () => unsupported("declarationCommand"),
    claimComponent: () => unsupported("claimComponent"),
    claimLegacyComponent: () => unsupported("claimLegacyComponent"),
    instances: () => unsupported("instances"),
  };
}
