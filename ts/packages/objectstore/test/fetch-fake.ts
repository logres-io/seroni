/**
 * A `fetch` made from a function. `typeof fetch` also has Bun's `preconnect`, which the stores never call; a call
 * to it here fails the test with a message rather than doing nothing.
 */
export function fetchOf(fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
  return Object.assign(fn, {
    preconnect(): never {
      throw new Error("fetchOf: a fake fetch has no preconnect; the store under test must not call it");
    },
  });
}
