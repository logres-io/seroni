import { err, ok, type Result } from "@seroni/core";
import { createDispatchJob } from "@seroni/usecase";

/** The checks of the dispatch job itself on an application code and a target. */
export function createDispatchJobCheck(application: string, targetUrl: string): Result<void, string> {
  const res = createDispatchJob({ code: `${application}:long-run:check`, targetUrl });
  return res.ok ? ok(undefined) : err(res.error);
}
