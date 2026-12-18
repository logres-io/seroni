import type { Rule } from "./rule.ts";
import { injectedClock, workflowDeterminism } from "./rules/clock.ts";
import { jobTypeCode } from "./rules/job-type.ts";
import { literalOf } from "./rules/literal-of.ts";
import { logContext } from "./rules/log-context.ts";
import { handledOutcome } from "./rules/outcome.ts";
import { rawHtml } from "./rules/raw-html.ts";
import { secretSink } from "./rules/secret-sink.ts";
import { versionCheck } from "./rules/version-check.ts";
import { writeBoundary } from "./rules/write-boundary.ts";

// The workflow rule stands before the clock rule: of two findings at one place the first is kept.
export const RULES: readonly Rule[] = [
  secretSink,
  writeBoundary,
  workflowDeterminism,
  injectedClock,
  versionCheck,
  literalOf,
  jobTypeCode,
  logContext,
  handledOutcome,
  rawHtml,
];
