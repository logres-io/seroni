import type { ServiceError } from "@seroni/core";

/** What a page shows for an error that is not an expected failure (server-rendered-ui contract, error mapping). */
export const GENERIC_FAILURE = "The request could not be completed. Try again, or reload the page.";

/**
 * What a page shows for an error a handler got back, mapped from a `ServiceError` or a use case's `UseCaseError`
 * (contract section 8, form posts and failures): the status, the code, a message that is safe to show and the
 * string details of an expected failure.
 */
export class Failure {
  /** The HTTP status of the error, 400 to 599 (500 for an error that is not a `ServiceError`); a Datastar answer is 200 whatever this is, the real status is only logged. */
  readonly status: number;
  /** The error code of the envelope (`VALIDATION`, `ORDER_CLOSED`), `INTERNAL` for an unexpected error. */
  readonly code: string;
  /** Safe to show: the message of an expected (4xx) failure, a generic sentence for anything else. */
  readonly message: string;
  /** The error's string details (field name to message); empty for an unexpected error. */
  readonly details: Readonly<Record<string, string>>;

  constructor(status: number, code: string, message: string, details: Readonly<Record<string, string>> = {}) {
    this.status = status;
    this.code = code;
    this.message = message;
    this.details = details;
  }

  /** A failure caused by the request (a 4xx): the user can be told why. */
  expected(): boolean {
    return this.status >= 400 && this.status < 500;
  }

  /** A failure a native form post answers by showing the form again with the message and 422: a validation failure (400), a conflict or a broken business rule (409) or a 422. The others are not about the form's fields: the handler returns the error. */
  rerender(): boolean {
    return this.status === 400 || this.status === 409 || this.status === 422;
  }

  /** The status of the re-rendered page of a native form post: 422 when {@link Failure.rerender}, else the failure's own status. */
  formStatus(): number {
    return this.rerender() ? 422 : this.status;
  }

  /** The short headline of a flash message for the failure. */
  title(): string {
    if (this.status === 403 || this.status === 401) return "Not allowed.";
    if (this.status === 404) return "Not found.";
    if (this.status === 409) return "That could not be done.";
    if (this.expected()) return "Check the details.";
    return "Something went wrong.";
  }
}

function isServiceErrorLike(e: unknown): e is ServiceError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as ServiceError).httpStatus === "number" &&
    typeof (e as ServiceError).code === "string" &&
    typeof (e as ServiceError).message === "string"
  );
}

/** The first `ServiceError` of an error's `cause` chain, outermost first (Go's `errors.As`). */
function serviceErrorIn(thrown: unknown): ServiceError | undefined {
  const seen = new Set<unknown>();
  let cur: unknown = thrown;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (isServiceErrorLike(cur)) return cur;
    cur = typeof cur === "object" && "cause" in cur ? cur.cause : undefined;
  }
  return undefined;
}

/**
 * Maps an error to a {@link Failure}. A `ServiceError` (a use case's `UseCaseError` is one) with a 4xx status keeps
 * its code, message and details; anything else, a 5xx included, becomes a failure with the generic message, because
 * its message may name internals. The error may be wrapped: its `cause` chain is searched.
 */
export function classify(error: unknown): Failure {
  const se = serviceErrorIn(error);
  if (se !== undefined) {
    if (se.httpStatus >= 400 && se.httpStatus < 500) return new Failure(se.httpStatus, se.code, se.message, se.details);
    return new Failure(se.httpStatus, se.code, GENERIC_FAILURE);
  }
  return new Failure(500, "INTERNAL", GENERIC_FAILURE);
}

/** What {@link Ui.fail} answers: the failure, and the Datastar answer when the request was a Datastar one. */
export interface FailResult {
  readonly failure: Failure;
  /**
   * Set on a Datastar request: status 200 and one error flash patch, the answer to return as it is. Unset on a
   * native request, which nothing was written for: re-render the form with the failure when
   * `failure.rerender()` (`views.page(req, title, form, { status: failure.formStatus() })`, with `failure.message`
   * and `failure.details` in the page), otherwise return the error for the framework to answer.
   */
  readonly response?: Response;
}
