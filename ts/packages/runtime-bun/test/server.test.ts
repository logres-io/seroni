import { bunServer } from "../src/index.ts";
import { serverSuite } from "../../runtime-node/test/server-suite.ts";

// Bun.serve exists only on Bun; on Node the whole suite reports as skipped.
serverSuite("bunServer", () => bunServer(), { skip: !("Bun" in globalThis) });
