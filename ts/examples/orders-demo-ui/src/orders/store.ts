import { cancellable, type Order, type Status } from "./order.ts";

/** One page of a listing. */
export interface Listing {
  /** The orders on the page. */
  readonly rows: readonly Order[];
  /** How many orders match. */
  readonly total: number;
  /** How many pages there are. */
  readonly pages: number;
  /** This page, clamped into range. */
  readonly page: number;
}

export type SortColumn = "customer" | "status" | "total" | "created";

/** What {@link Store.list} lists: every field optional (any customer, any status, newest first, page 1, 10 rows). */
export interface ListOptions {
  /** A case-insensitive part of the customer's name. */
  readonly q?: string;
  /** A status; absent or empty is all. */
  readonly status?: string;
  readonly sort?: string;
  readonly descending?: boolean;
  /** 1-based. */
  readonly page?: number;
  readonly rows?: number;
}

const NAMES = [
  "Ada Lovelace",
  "Grace Hopper",
  "Alan Turing",
  "Edsger Dijkstra",
  "Barbara Liskov",
  "Donald Knuth",
  "Margaret Hamilton",
  "Dennis Ritchie",
  "Ken Thompson",
  "Frances Allen",
  "Tony Hoare",
  "Leslie Lamport",
] as const;

const SEED_STATUSES: readonly Status[] = ["PENDING", "PAID", "SHIPPED", "PAID", "CANCELLED", "PENDING"];

const HOUR_MS = 3_600_000;

function compare<T extends string | number>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The demo's orders in memory. The demo has no database and no sign-in. */
export class Store {
  readonly #orders: Order[] = [];
  #sequence = 0;

  /** A store with a small seed, dated from `now`. */
  static seeded(now: Date): Store {
    const s = new Store();
    for (let i = 0; i < 23; i++) {
      s.add(
        NAMES[i % NAMES.length] as string,
        SEED_STATUSES[i % SEED_STATUSES.length] as Status,
        1_250 + ((i * 3_719) % 98_000),
        new Date(now.getTime() - (i * 7 + 1) * HOUR_MS),
      );
    }
    return s;
  }

  /** Adds an order and returns it. */
  add(customer: string, status: Status, totalCents: number, createdAt: Date): Order {
    this.#sequence++;
    const o: Order = { id: `ord-${String(this.#sequence).padStart(4, "0")}`, customer, status, totalCents, createdAt };
    this.#orders.push(o);
    return o;
  }

  /** One order, or `undefined`. */
  find(id: string): Order | undefined {
    return this.#orders.find((o) => o.id === id);
  }

  /** Cancels an order that can still be cancelled; `undefined` when there is none or it cannot be cancelled. */
  cancel(id: string): Order | undefined {
    const i = this.#orders.findIndex((o) => o.id === id);
    const o = this.#orders[i];
    if (o === undefined || !cancellable(o)) return undefined;
    const cancelled: Order = { ...o, status: "CANCELLED" };
    this.#orders[i] = cancelled;
    return cancelled;
  }

  /** Lists orders: filtered, sorted (`customer`, `status`, `total` or anything else for `created`) and paged. */
  list(o: ListOptions = {}): Listing {
    const needle = (o.q ?? "").trim().toLowerCase();
    const status = o.status ?? "";
    const rows = Math.max(1, o.rows ?? 10);
    const sort = o.sort ?? "created";
    const descending = o.descending ?? false;
    const matching = this.#orders.filter(
      (x) => (needle === "" || x.customer.toLowerCase().includes(needle)) && (status === "" || x.status === status),
    );
    const by = (a: Order, b: Order): number => {
      switch (sort) {
        case "customer":
          return compare(a.customer.toLowerCase(), b.customer.toLowerCase());
        case "status":
          return compare(a.status, b.status);
        case "total":
          return compare(a.totalCents, b.totalCents);
        default:
          return compare(a.createdAt.getTime(), b.createdAt.getTime());
      }
    };
    matching.sort((a, b) => {
      const c = descending ? -by(a, b) : by(a, b);
      return c !== 0 ? c : compare(a.id, b.id);
    });
    const pages = Math.max(1, Math.ceil(matching.length / rows));
    const page = Math.min(Math.max(o.page ?? 1, 1), pages);
    const from = (page - 1) * rows;
    return { rows: matching.slice(from, from + rows), total: matching.length, pages, page };
  }
}
