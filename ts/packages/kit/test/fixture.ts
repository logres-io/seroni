import { readFileSync } from "node:fs";
import { raw, type Child, type Html } from "@seroni/views";

/**
 * One case of the kit's language-neutral fixtures (ui-kit/fixtures/README.md): the props, the slots as raw markup,
 * and where the golden came from.
 *
 * Props are read through a recording proxy: a prop the fixture gives and the component never reads fails the case,
 * so a misspelt name cannot silently test the defaults (TypeScript's form of Go's `DisallowUnknownFields`). A list's
 * entries are recorded as `items[].title`. Every slot the fixture fills must be taken.
 */
export class Fixture {
  /** The case's .json file. */
  readonly path: string;
  readonly source: string;
  readonly #props: Readonly<Record<string, unknown>>;
  readonly #slots: Readonly<Record<string, string>>;
  readonly #given = new Set<string>();
  readonly #read = new Set<string>();
  readonly #taken = new Set<string>();

  /** The case at `path`; `props` replaces its props (the XSS sweep's payload copies). */
  constructor(path: string, props?: Readonly<Record<string, unknown>>) {
    this.path = path;
    const doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    for (const k of Object.keys(doc)) {
      if (!["props", "slots", "source", "notes"].includes(k)) throw new Error(`fixture ${path}: unknown key ${JSON.stringify(k)}`);
    }
    this.source = typeof doc["source"] === "string" ? doc["source"] : "";
    this.#slots = (doc["slots"] ?? {}) as Record<string, string>;
    const own = props ?? ((doc["props"] ?? {}) as Record<string, unknown>);
    this.#collect(own, "");
    this.#props = this.#track(own, "") as Record<string, unknown>;
  }

  /**
   * The props, as the component's props type (the fixture is the test's data; the proxy records what is read).
   * `extra` adds what the renderer supplies itself (named slots, a function built from a template string) without
   * reading the fixture's props: never write `{ ...f.props(), footer }`, which reads every prop and so turns the
   * strict check off.
   */
  props<P>(extra?: Readonly<Record<string, unknown>>): P {
    if (extra === undefined) return this.#props as P;
    const props = this.#props;
    return new Proxy(props, {
      get: (target, k, receiver) => (typeof k === "string" && Object.hasOwn(extra, k) ? extra[k] : Reflect.get(target, k, receiver)),
      has: (target, k) => (typeof k === "string" && Object.hasOwn(extra, k)) || Reflect.has(target, k),
      ownKeys: (target) => [...new Set([...Reflect.ownKeys(target), ...Object.keys(extra)])],
      getOwnPropertyDescriptor: (target, k) =>
        typeof k === "string" && Object.hasOwn(extra, k)
          ? { value: extra[k], enumerable: true, configurable: true, writable: false }
          : Reflect.getOwnPropertyDescriptor(target, k),
    }) as P;
  }

  /**
   * Accepts props the component has in its props type but does not read in this part (drawer-content shares the
   * drawer's props, whose `label` only the drawer's frame writes): Go's decoder accepts any field of the struct.
   */
  unread(...names: string[]): this {
    for (const n of names) this.#read.add(n);
    return this;
  }

  /** A named slot as raw markup (`default` is the children), or `undefined` when the fixture does not fill it. */
  slot(name: string): Html | undefined {
    if (!Object.hasOwn(this.#slots, name)) return undefined;
    this.#taken.add(name);
    // seroni-lint-ignore raw-html: fixture slots are the kit's own test data, inserted verbatim as the README says
    return raw(this.#slots[name]!);
  }

  /** The default slot as children (none when the fixture has no default slot). */
  children(): Child[] {
    const s = this.slot("default");
    return s === undefined ? [] : [s];
  }

  /** What the component did not take: props given and never read, slots filled and never taken. */
  leftovers(): string[] {
    const out: string[] = [];
    for (const p of this.#given) if (!this.#read.has(p)) out.push(`prop ${p}`);
    for (const s of Object.keys(this.#slots)) if (!this.#taken.has(s)) out.push(`slot ${s}`);
    return out;
  }

  #collect(v: unknown, path: string): void {
    if (Array.isArray(v)) {
      for (const x of v) this.#collect(x, `${path}[]`);
    } else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        const p = path === "" ? k : `${path}.${k}`;
        this.#given.add(p);
        this.#collect(x, p);
      }
    }
  }

  #track(v: unknown, path: string): unknown {
    if (v === null || typeof v !== "object") return v;
    const isList = Array.isArray(v);
    const read = this.#read;
    const key = (k: string): string => (isList ? `${path}[]` : path === "" ? k : `${path}.${k}`);
    const tracked = isList
      ? (v as unknown[]).map((x) => this.#track(x, `${path}[]`))
      : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.#track(x, key(k))]));
    return new Proxy(tracked, {
      get(target, k, receiver) {
        if (typeof k === "string" && Object.hasOwn(target, k) && !isList) read.add(key(k));
        return Reflect.get(target, k, receiver) as unknown;
      },
      has(target, k) {
        if (typeof k === "string" && !isList) read.add(key(k));
        return Reflect.has(target, k);
      },
      getOwnPropertyDescriptor(target, k) {
        if (typeof k === "string" && !isList) read.add(key(k));
        return Reflect.getOwnPropertyDescriptor(target, k);
      },
    });
  }
}

/** Renders one fixture case with the component it is for. */
export type Renderer = (f: Fixture) => Child;

/** A component whose only slot is the default one: `fn(props, ...children)`. */
export function simple<P>(fn: (p: P, ...children: Child[]) => Child): Renderer {
  return (f) => fn(f.props<P>(), ...f.children());
}
