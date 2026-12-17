import { ApplicationCode, ok, type Result, type StartupError } from "@seroni/core";
import { platformFlagsDriver, type FlagDeclaration, type FlagsDriver } from "@seroni/flags";
import type { FlowCatalystBuilt } from "./module.ts";
import { refusal } from "./serve.ts";

/**
 * The flags driver of the platform the module is connected to, for `buildFlags`: the module's HTTP
 * client, its token for the live stream, and the clients' codes it learns. The driver itself is
 * `PlatformFlagStore` of `@seroni/flags`.
 */
export function platformFlags(
  built: FlowCatalystBuilt,
  definitions: readonly FlagDeclaration[] = [],
): Result<FlagsDriver, StartupError> {
  if (!built.enabled) {
    return refusal("flowcatalyst.enabled", "must be true for feature flags to come from the platform; without it, use another flags driver");
  }
  const { platform } = built;
  const application = ApplicationCode.parse(platform.application);
  if (!application.ok) return refusal("flowcatalyst.application", application.error.message);
  return ok(
    platformFlagsDriver({
      client: platform.httpClient,
      application: application.value,
      definitions,
      ...(platform.clock !== undefined ? { clock: platform.clock } : {}),
      async streamHeaders() {
        const token = await built.accessToken();
        if (!token.ok) throw new Error(token.error);
        return { Authorization: `Bearer ${token.value.reveal()}` };
      },
      onClientAlias: (identifier, id) => platform.rememberClientAlias(identifier, id),
    }),
  );
}
