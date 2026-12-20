// The TypeScript counterpart of the Go orders-demo-templ and the Java orders-demo-jte: the orders pages as a
// server-rendered application on @seroni/ui (typed h() components, Datastar). It needs no database and no
// configuration file; the same browser check runs against it.
//
//   node src/main.ts serve --port <free port>
//
// It binds 127.0.0.1 and has no default port: choose one that is free (never 8080).
import { launch, ok } from "@seroni/core";
import { declareDemo } from "./app.ts";
import { parseServe } from "./serve.ts";

const parsed = parseServe(process.argv.slice(2));
if (!parsed.ok) {
  process.stderr.write(`${parsed.error}\n`);
  process.exitCode = 2;
} else {
  const demo = declareDemo({ port: parsed.port });
  process.exitCode = await launch(demo.app, ["serve"], async (boot) => {
    const built = demo.build(boot);
    return built.ok ? ok(built.value.serve) : built;
  });
}
