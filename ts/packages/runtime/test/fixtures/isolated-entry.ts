import { threadId } from "node:worker_threads";
import { runIsolatedWorkerEntry } from "@seroni/runtime";

interface WorkerConfig {
  readonly dbPoolSize: number;
  readonly tag?: string;
}

void runIsolatedWorkerEntry<WorkerConfig>(async (rt) => {
  let ticks = 0;
  const interval = setInterval(() => {
    if (rt.signal.aborted) return;
    ticks++;
    rt.send({ type: "tick", ticks, threadId, dbPoolSize: rt.workerData.dbPoolSize, tag: rt.workerData.tag });
  }, 25);

  rt.onMessage((msg) => {
    if (typeof msg === "object" && msg !== null && (msg as { ping?: boolean }).ping) {
      rt.send({ type: "pong", threadId, dbPoolSize: rt.workerData.dbPoolSize });
    }
  });

  rt.ready();

  return () => {
    clearInterval(interval);
    rt.send({ type: "stopped", ticks, threadId });
  };
});
