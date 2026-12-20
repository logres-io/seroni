// Builds the <fc-push> island the server-rendered UI pages load
// (docs/contracts/server-rendered-ui.md section 21): src/fc-push.ts and src/listener.ts with the
// push reader core, ui/packages/push/src/core.ts, bundled unchanged. Run with
// `npm ci && npm run build` in this directory after a change to one of those three files. The
// bundle is written into java/seroni-ui/src/main/resources/fw-ui (FW_UI_OUT overrides the
// directory) and committed; the Go module copies it with go/internal/conformance/sync-shared.sh.
//
// The bundle is first-party code only, so it travels without a licence notice: the build fails
// if anything from node_modules ends up in it.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = process.env.FW_UI_OUT
  ? process.env.FW_UI_OUT.replace(/\/?$/, "/")
  : fileURLToPath(new URL("../../../java/seroni-ui/src/main/resources/fw-ui/", import.meta.url));

const result = await build({
  entryPoints: [here + "src/fc-push.ts"],
  outfile: out + "fc-push.js",
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2022",
  legalComments: "none",
  banner: {
    js: "// <fc-push>: built by ui-kit/islands/push from its src/ and ui/packages/push/src/core.ts. Do not edit; rebuild.",
  },
  metafile: true,
  logLevel: "info",
});

const inputs = Object.keys(result.metafile.inputs).sort();
const foreign = inputs.filter((i) => i.includes("node_modules"));
if (foreign.length > 0) {
  console.error("fc-push.js must bundle first-party code only; found:\n  " + foreign.join("\n  "));
  process.exit(1);
}
console.log("bundled:\n  " + inputs.join("\n  "));
