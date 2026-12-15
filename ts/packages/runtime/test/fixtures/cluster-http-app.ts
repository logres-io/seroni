import fs from "node:fs";
import { compileApp, json, route } from "@seroni/http";
import { RUNTIME_NAME, serveCluster } from "@seroni/runtime";

async function main(): Promise<void> {
  const port = Number.parseInt(process.env["TEST_CLUSTER_PORT"] ?? "0", 10);
  const workers = Number.parseInt(process.env["TEST_CLUSTER_WORKERS"] ?? "2", 10);
  const bgMarkerFile = process.env["TEST_BG_MARKER_FILE"];

  const res = await serveCluster({
    workers,
    drainTimeoutMs: 3_000,
    listen: { host: "127.0.0.1", port },
    createHandler(ctx) {
      const compiled = compileApp({
        routes: [
          route({
            method: "GET",
            path: "/info",
            handler: () =>
              json(200, {
                workerId: ctx.workerId,
                workerCount: ctx.workerCount,
                isClustered: ctx.isClustered,
                reusePort: ctx.reusePort,
                pid: process.pid,
                runtime: RUNTIME_NAME,
              }),
          }),
        ],
      });
      if (!compiled.ok) {
        throw new Error("failed to compile test app");
      }
      return {
        handler: compiled.value.handler,
        beginDrain: () => compiled.value.beginDrain(),
      };
    },
    background(bgCtx) {
      if (bgMarkerFile) {
        fs.appendFileSync(
          bgMarkerFile,
          `start:${process.pid}:${bgCtx.workerCount}:${bgCtx.isIsolated}\n`,
        );
      }
      const timer = setInterval(() => {
        // Keep background process alive until SIGTERM/SIGINT
      }, 1000);
      return {
        close() {
          clearInterval(timer);
          if (bgMarkerFile) {
            fs.appendFileSync(bgMarkerFile, `stop:${process.pid}\n`);
          }
        },
      };
    },
  });

  if (!res.ok) {
    console.error("fixture cluster failed:", res.error.problems);
    process.exit(1);
  }
}

void main();
