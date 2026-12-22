import { err, ok, type Result } from "@seroni/core";
import type { SqlTx } from "@seroni/db";

declare function store(): Promise<Result<void, string>>;
declare function send(): Promise<number>;
declare const ready: boolean;
declare const maybe: { check(n: number): Result<number, string> } | undefined;
const check = (n: number): Result<number, string> => (n > 0 ? ok(n) : err("n is not positive"));

export async function bad(): Promise<void> {
  await store(); // want: handled-outcome
  check(1); // want: handled-outcome
  send(); // want: handled-outcome
  send().finally(() => undefined); // want: handled-outcome
  ready && (await store()); // want: handled-outcome
  ready ? await send() : send(); // want: handled-outcome
  maybe?.check(1); // want: handled-outcome
}

export async function good(tx: SqlTx): Promise<void> {
  const stored = await store();
  if (!stored.ok) await tx.rollback();
  void store();
  await send();
  send().catch(() => undefined);
  send().then(
    () => undefined,
    () => undefined,
  );
  [1].forEach(check);
}
