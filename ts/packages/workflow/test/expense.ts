import { defineKind, defineToken, fatal, retryAfter } from "../src/index.ts";

export interface ExpenseInput {
  readonly id: string;
  readonly amount: number;
}

export interface ExpenseData {
  readonly id: string;
  readonly amount: number;
  readonly escalated: number;
  readonly decision: string;
  readonly paymentRef: string;
  readonly compensated: string;
}

export interface ExpenseOutput {
  readonly result: string;
}

export interface Decision {
  readonly approved: boolean;
  readonly by: string;
}

export const approval = defineToken<Decision>("approval");

/** What the external state does; each test sets it. */
export interface Behavior {
  pay: (key: string, attempt: number) => Promise<string>;
  readonly keys: string[];
  readonly attempts: number[];
  payCalls: number;
}

export function newBehavior(): Behavior {
  const b: Behavior = {
    pay: async (key) => `ref-${key}`,
    keys: [],
    attempts: [],
    payCalls: 0,
  };
  return b;
}

export const expenseKind = defineKind<ExpenseInput, ExpenseData, ExpenseOutput>("approve-expense", {
  description: "Manager approval of an expense, with escalation and a payout.",
  initialState: "notify-manager",
  defaultTimeoutMs: 30 * 24 * 3_600_000,
  stages: [
    { key: "review", label: "Review" },
    { key: "payout", label: "Payout" },
  ],
  allowOperatorSignal: true,
});

export function expenseBuilder(b: Behavior) {
  return expenseKind
    .define((i) => ({ id: i.id, amount: i.amount, escalated: 0, decision: "", paymentRef: "", compensated: "" }))
    .txState(
      "notify-manager",
      { label: "Notify manager", stage: "review", transitionsTo: ["await-approval"] },
      async (s) => {
        await s.tx.execute("INSERT INTO test_notes (run_id, note) VALUES ($1, $2)", [s.id, `notify:${s.data.id}`]);
        return s.sleep(3_600_000, "await-approval", s.data).withAttr("phase", "notified");
      },
    )
    .waitState(
      "await-approval",
      {
        label: "Awaiting manager decision",
        stage: "review",
        transitionsTo: ["pay", "mark-rejected"],
        timeoutTo: "escalate",
      },
      (run, data, w) =>
        w
          .onSignal(
            approval.for(data.id),
            (s, d) =>
              d.approved
                ? s.goto("pay", { ...s.data, decision: d.by })
                : s.goto("mark-rejected", { ...s.data, decision: d.by }),
            { assigneeRole: "manager", label: `Approve expense ${data.id}` },
          )
          .timeout(24 * 3_600_000, "escalate", (d) => ({ ...d, escalated: d.escalated + 1 })),
    )
    .txState(
      "escalate",
      { label: "Escalate to director", transitionsTo: ["await-approval", "mark-rejected"] },
      (s) => (s.data.escalated >= 2 ? s.goto("mark-rejected", s.data) : s.goto("await-approval", s.data)),
    )
    .externalState(
      "pay",
      {
        label: "Transfer payout",
        stage: "payout",
        transitionsTo: ["done"],
        onPermanentFailure: "compensate",
        retries: 3,
        backoffMs: [10_000, 60_000],
      },
      async (s) => {
        b.payCalls++;
        b.keys.push(s.idempotencyKey);
        b.attempts.push(s.attempt);
        const ref = await b.pay(s.idempotencyKey, s.attempt);
        return s.goto("done", { ...s.data, paymentRef: ref });
      },
    )
    .txState("done", { label: "Paid", terminal: true }, (s) => s.complete({ result: "paid" }, s.data))
    .txState("mark-rejected", { label: "Record rejection", terminal: true }, (s) =>
      s.complete({ result: "rejected" }, s.data),
    )
    .txState("compensate", { label: "Mark payout failed", terminal: true }, (s) =>
      s.complete({ result: `compensated:${s.lastError?.code ?? "?"}:${s.lastError?.state ?? "?"}` }, {
        ...s.data,
        compensated: s.lastError?.code ?? "",
      }),
    );
}

export { fatal, retryAfter };
