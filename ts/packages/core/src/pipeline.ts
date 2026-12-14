export type Next<I, O> = (input: I) => Promise<O>;

export type Middleware<I, O> = (input: I, next: Next<I, O>) => Promise<O>;

/**
 * Composes an ordered list of middleware around a terminal handler.
 * The first middleware in the list is outermost.
 */
export function composePipeline<I, O>(
  middleware: readonly Middleware<I, O>[],
  terminal: Next<I, O>,
): Next<I, O> {
  return middleware.reduceRight<Next<I, O>>(
    (next, mw) => (input: I) => mw(input, next),
    terminal,
  );
}
