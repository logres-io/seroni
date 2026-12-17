import { launch, ok } from "@seroni/core";
import { declareOrdersDemo } from "./server.ts";

// `serve` is the default command: no argument, or `serve`. `openapi [--out <file>]` and `routes` are
// declaration-phase commands (OpenApiModule): they run before configuration is read.
const args = process.argv.slice(2);
const demo = declareOrdersDemo();
process.exitCode = await launch(demo.app, args[0] === undefined ? ["serve"] : args, async (boot) => {
  const built = await demo.build(boot);
  return built.ok ? ok(built.value.http.serve) : built;
});
