import { STATUSES } from "./order.ts";

export type FormField = "customer" | "amount" | "status";

/** The create form's state: what the user typed, the problems found and whether to show it open. */
export interface NewOrderForm {
  readonly customer: string;
  /** In currency units. */
  readonly amount: string;
  readonly status: string;
  /** Field name to message. */
  readonly errors: ReadonlyMap<FormField, string>;
  /** A problem that belongs to no field. */
  readonly formError: string;
  /** Whether the dialog renders open (a failed submit). */
  readonly open: boolean;
}

/** An empty, closed form. */
export function emptyForm(): NewOrderForm {
  return { customer: "", amount: "", status: "PENDING", errors: new Map(), formError: "", open: false };
}

/** The message of a field (`""` when it has none). */
export function fieldError(f: NewOrderForm, field: FormField): string {
  return f.errors.get(field) ?? "";
}

const AMOUNT = /^(\d{1,9})(?:\.(\d{1,2}))?$/;

/** The amount in cents: 0 when the text is not a positive amount with at most two decimals. */
export function cents(amount: string): number {
  const m = AMOUNT.exec(amount);
  if (m === null) return 0;
  const frac = `${m[2] ?? ""}00`.slice(0, 2);
  return Number(m[1]) * 100 + Number(frac);
}

/** Checks submitted values (the first value of each field): the form is closed and valid, or open with its errors. */
export function validate(values: ReadonlyMap<string, string>): NewOrderForm {
  const customer = (values.get("customer") ?? "").trim();
  const amount = (values.get("amount") ?? "").trim();
  const status = values.get("status") ?? "PENDING";
  const errors = new Map<FormField, string>();
  const n = [...customer].length;
  if (n < 2) errors.set("customer", "Enter the customer's name (at least 2 characters).");
  else if (n > 80) errors.set("customer", "The name is too long (80 characters at most).");
  if (cents(amount) <= 0) errors.set("amount", "Enter an amount greater than zero, for example 49.90.");
  if (!(STATUSES as readonly string[]).includes(status) || status === "CANCELLED") errors.set("status", "Choose a status.");
  return { customer, amount, status, errors, formError: "", open: errors.size > 0 };
}
