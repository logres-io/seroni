import { LongRun } from "../../src/longrun.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  "long-run": simple(LongRun),
  // long-run.md's second fixture directory: the same component in gateway mode.
  "long-run-push": simple(LongRun),
};
