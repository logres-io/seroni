import { createHash } from "node:crypto";
import { cpuTransfer, defineCpuWorkerTasks } from "@seroni/runtime";

defineCpuWorkerTasks({
  sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  },
  doubleBytes(buf: ArrayBuffer) {
    const view = new Uint8Array(buf);
    for (let i = 0; i < view.length; i++) {
      view[i] = ((view[i] ?? 0) * 2) & 0xff;
    }
    return cpuTransfer({ byteLength: buf.byteLength, buffer: buf }, [buf]);
  },
});
