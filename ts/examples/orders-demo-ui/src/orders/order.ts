import type { BadgeVariant } from "@seroni/kit";

/** The order statuses, in the order the filter lists them. */
export const STATUSES = ["PENDING", "PAID", "SHIPPED", "CANCELLED"] as const;

export type Status = (typeof STATUSES)[number];

/** Whether a text is one of the statuses. */
export function isStatus(s: string): s is Status {
  return (STATUSES as readonly string[]).includes(s);
}

/** An order as the demo pages show it. */
export interface Order {
  /** `ord-0001`. */
  readonly id: string;
  readonly customer: string;
  readonly status: Status;
  readonly totalCents: number;
  readonly createdAt: Date;
}

/** The total as money, for example `1,234.50`. */
export function total(o: Order): string {
  const whole = String(Math.trunc(o.totalCents / 100));
  let out = "";
  for (let i = 0; i < whole.length; i++) {
    if (i > 0 && (whole.length - i) % 3 === 0) out += ",";
    out += whole[i];
  }
  return `${out}.${String(o.totalCents % 100).padStart(2, "0")}`;
}

/** The badge variant of the status. */
export function badgeVariant(o: Order): BadgeVariant {
  switch (o.status) {
    case "PAID":
      return "success";
    case "SHIPPED":
      return "info";
    case "CANCELLED":
      return "destructive";
    default:
      return "secondary";
  }
}

/** The status as a label, for example `Pending`. */
export function statusLabel(o: Order): string {
  return o.status.slice(0, 1) + o.status.slice(1).toLowerCase();
}

/** Whether the order can still be cancelled (PENDING and PAID). */
export function cancellable(o: Order): boolean {
  return o.status === "PENDING" || o.status === "PAID";
}
