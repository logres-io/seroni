import ts from "typescript";
import type { Rule } from "../rule.ts";

/**
 * The code of a job type (write-path contract section 7b): `validJobTypeCode` of `@seroni/usecase` checks the same
 * pattern, and the lint tests hold the two together.
 */
export const JOB_TYPE_CODE = /^[a-z][a-z0-9-]*(?::[A-Za-z0-9._-]+)+$/;
export const JOB_TYPE_CODE_MAX = 255;

/** Whether a job type code is one `jobType` accepts. */
export function lintJobTypeCode(code: string): boolean {
  return code.length <= JOB_TYPE_CODE_MAX && JOB_TYPE_CODE.test(code);
}

/**
 * `jobType` throws at start-up on a refused code, so a module-level declaration would stop the application from
 * starting: the rule reports a refused literal, and a code that is not a literal (use `parseJobType` for a code
 * known only at run time), before that.
 */
export const jobTypeCode: Rule = {
  name: "job-type",
  summary: "jobType with a code that is not a literal, or a literal it refuses, which throws at start-up.",
  check(node, { meaning: m, report }) {
    if (!ts.isCallExpression(node) || !m.names(node.expression, "@seroni/usecase", "", ["jobType"])) return;
    const argument = node.arguments[0];
    if (argument === undefined) return;
    const type = m.typeOf(argument);
    const literals = type.isUnion() ? type.types : [type];
    for (const t of literals) {
      if (!t.isStringLiteral()) {
        report(argument, "jobType throws on a refused code and takes a literal; use parseJobType for a code known only at run time");
        return;
      }
      if (!lintJobTypeCode(t.value)) {
        report(
          argument,
          `jobType("${t.value}") throws: a job type code is {application}:{name}, the application [a-z][a-z0-9-]* and then one or more segments of [A-Za-z0-9._-] separated by ':', at most ${JOB_TYPE_CODE_MAX} characters`,
        );
      }
    }
  },
};
