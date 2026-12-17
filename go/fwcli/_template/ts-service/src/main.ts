import { launch, ok } from "@seroni/core";
import { declareService } from "./app.ts";

// `serve` is the default command. `openapi [--out <file>]` and `routes [--json]` are declaration-phase
// commands (OpenApiModule): they run before configuration is read. `sync [--dry-run]` is registered by the
// platform module.
const args = process.argv.slice(2);
const service = declareService();
process.exitCode = await launch(service.app, args[0] === undefined ? ["serve"] : args, async (boot) => {
  const built = await service.build(boot);
  return built.ok ? ok(built.value.http.serve) : built;
});
