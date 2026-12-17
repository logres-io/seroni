import { randomUUID } from "node:crypto";
import { defineKind, type TxContext } from "@seroni/workflow";

interface Data {
  readonly startedAt: number;
  readonly key: string;
}

function stamp(): string {
  return new Date().toISOString(); // want: workflow-determinism
}
const deeper = (): string => stamp();

async function book(s: TxContext<Data, "done", void>) {
  return s.goto("done", { ...s.data, key: randomUUID() }); // want: workflow-determinism
}

const kind = defineKind<{ readonly n: number }, Data, void>("order", { initialState: "book" });

export const bad = kind
  .define((input) => ({ startedAt: Date.now() + input.n, key: "" })) // want: workflow-determinism
  .txState("book", { transitionsTo: ["done"] }, book)
  .externalState("call", { transitionsTo: ["done"] }, async (s) => {
    const key = deeper() + Math.random(); // want: workflow-determinism
    return s.goto("done", { ...s.data, key });
  });

export const good = kind
  .define((input) => ({ startedAt: input.n, key: "" }))
  .txState("book", { transitionsTo: ["done"] }, (s) => {
    const due = new Date(s.now + 60_000).toISOString();
    return s.goto("done", { ...s.data, key: `${s.id}:${due}` });
  });

/** Random values are fine outside a workflow. */
export const jitter = (): number => Math.random();
