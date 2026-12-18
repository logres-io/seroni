import { err, ok, type Result } from "@seroni/core";
import type { SchemaBase, Static } from "@seroni/schema";
import { createDispatchJob, type DispatchJob, type DispatchJobInput, type JsonValue } from "./types.ts";

/**
 * The options of a job made by a job type: every option of {@link createDispatchJob} but the code, the target
 * and the payload, and checked the same way.
 */
export type JobOptions = Omit<DispatchJobInput, "code" | "targetUrl" | "jsonPayload" | "payloadText" | "contentType">;

const CODE = /^[a-z][a-z0-9-]*(?::[A-Za-z0-9._-]+)+$/;
const CODE_MAX = 255;
const BRAND: unique symbol = Symbol.for("seroni.usecase.JobType");

export interface JobTypeOptions {
  /** The payload's name in the module's list and in a refused delivery's reason; default `the payload schema of {code}`. */
  readonly payloadName?: string;
}

/**
 * A dispatch job's code bound to the schema of its payload, declared once next to the schema (write-path contract
 * section 7b):
 *
 * ```ts
 * export const InvoiceExport = Obj({ invoiceId: Str() });
 * export const BillingExport = jobType("orders:billing:export", InvoiceExport);
 * ```
 *
 * The sender makes the job with {@link JobType.job} and the receiver registers its handler with the same value
 * (`Receivers.onJob` of `@seroni/logres`), so a misspelt code or a payload of another shape is a type error, not a
 * delivery that fails. The payload is the schema's type as JSON. A job whose code is built at run time, or whose
 * payload is not JSON, is made with {@link createDispatchJob}.
 */
export class JobType<T> {
  readonly [BRAND] = true;
  /** The code: `{application}:{name}`, an exact code a receiver registers, never a pattern. */
  readonly code: string;
  /** The payload's schema: the receiver decodes the data with it. */
  readonly schema: SchemaBase<T>;
  /** The payload's name, for the module's list and a refused delivery's reason. */
  readonly payloadName: string;

  private constructor(code: string, schema: SchemaBase<T>, payloadName: string) {
    this.code = code;
    this.schema = schema;
    this.payloadName = payloadName;
    Object.freeze(this);
  }

  /** @internal */
  static make<T>(code: string, schema: SchemaBase<T>, opts: JobTypeOptions): JobType<T> {
    return new JobType(code, schema, opts.payloadName ?? `the payload schema of ${code}`);
  }

  /**
   * A dispatch job of this type: its code, the payload as JSON (as `jsonPayload` writes it) and the options, which
   * are checked as {@link createDispatchJob} checks them. The job, and so the outbox row, is the one
   * `createDispatchJob({ code, targetUrl, jsonPayload: payload, ...options })` makes. A payload given among the
   * options is refused: the payload is the argument.
   */
  job(targetUrl: string, payload: T, options: JobOptions = {}): Result<DispatchJob, string> {
    for (const name of ["jsonPayload", "payloadText", "contentType"] as const) {
      if (name in options) {
        return err(`job type ${this.code}: jsonPayload, payloadText and contentType cannot be given to job, whose payload is its argument`);
      }
    }
    return createDispatchJob({ ...options, code: this.code, targetUrl, jsonPayload: payload as JsonValue });
  }
}

/** Whether a value is a declared {@link JobType} (one made by {@link jobType} or {@link parseJobType}). */
export function isJobType(v: unknown): v is JobType<unknown> {
  return typeof v === "object" && v !== null && (v as { [BRAND]?: unknown })[BRAND] === true;
}

/** The words of a refused code: they name the code and the rule. */
function refused(code: string): string {
  return `invalid job type: ${JSON.stringify(code)} must be {application}:{name}, the application [a-z][a-z0-9-]* and then one or more segments of [A-Za-z0-9._-] separated by ':', at most ${CODE_MAX} characters`;
}

/** Whether a code may be a job type's: the section 7b pattern, at most 255 characters. */
export function validJobTypeCode(code: string): boolean {
  return code.length <= CODE_MAX && CODE.test(code);
}

/** Declares a job type whose code is known only at run time; a refused code is an error. */
export function parseJobType<S extends SchemaBase<unknown>>(code: string, schema: S, opts: JobTypeOptions = {}): Result<JobType<Static<S>>, string> {
  if (!validJobTypeCode(code)) return err(refused(code));
  return ok(JobType.make(code, schema as SchemaBase<Static<S>>, opts));
}

/**
 * Declares a job type at module level; a refused code throws. The lint rule `job-type` reports a refused literal,
 * and a code that is not a literal, before the application starts.
 */
export function jobType<S extends SchemaBase<unknown>>(code: string, schema: S, opts: JobTypeOptions = {}): JobType<Static<S>> {
  const t = parseJobType(code, schema, opts);
  if (!t.ok) throw new Error(t.error);
  return t.value;
}
