import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { err, ok, type Result } from "@seroni/core";
import { argText, format, parseCatalog, placeholders, type Catalog, type Layer, type Message, type MessageArgs } from "./catalog.ts";
import { DEFAULT_LOCALE, language, normalizeTag, pluralCategory } from "./tags.ts";

/** Called for a lookup that finds the key in no catalog, not even English; tests fail on a raw key with it. */
export type OnMissing = (locale: string, key: string) => void;

/** The catalogs tried for a locale, in order: the tag, its language, then English, each once. */
function steps(locale: string): string[] {
  const tag = normalizeTag(locale);
  const out: string[] = [];
  if (tag !== "") {
    out.push(tag);
    const lang = language(tag);
    if (lang !== tag) out.push(lang);
  }
  if (!out.includes(DEFAULT_LOCALE)) out.push(DEFAULT_LOCALE);
  return out;
}

/**
 * The layered catalogs of an application, base first: the kit's, then the application's on top (i18n contract
 * sections 2 and 5a). Per key the lookup tries the locale's tag, its language, then English; within one of
 * those the topmost layer wins, so an application's English override does not beat the kit's Afrikaans for an
 * Afrikaans reader. A bundle is immutable: {@link Bundle.with} and {@link Bundle.onMissing} return new ones.
 */
export class Bundle {
  readonly #layers: readonly Layer[];
  readonly #missing: OnMissing | undefined;

  constructor(layers: readonly Layer[], missing?: OnMissing) {
    this.#layers = [...layers];
    this.#missing = missing;
  }

  /** This bundle with the layer on top. */
  with(layer: Layer): Bundle {
    return new Bundle([...this.#layers, layer], this.#missing);
  }

  /** This bundle, calling `fn` for every key no catalog has (the lookup then renders the key). */
  onMissing(fn: OnMissing): Bundle {
    return new Bundle(this.#layers, fn);
  }

  /** The tags some layer has a catalog for, sorted. */
  languages(): string[] {
    const tags = new Set<string>();
    for (const l of this.#layers) for (const t of l.keys()) tags.add(t);
    return [...tags].sort();
  }

  #find(locale: string, key: string): { message: Message; lang: string } | undefined {
    for (const tag of steps(locale)) {
      for (let i = this.#layers.length - 1; i >= 0; i--) {
        const m = this.#layers[i]?.get(tag)?.get(key);
        if (m !== undefined) return { message: m, lang: language(tag) };
      }
    }
    return undefined;
  }

  /** Whether some catalog has the key for the locale, its language or English. */
  has(locale: string, key: string): boolean {
    return this.#find(locale, key) !== undefined;
  }

  /**
   * The message for the key in the locale with the arguments applied, or `undefined` when no catalog has the
   * key. With `strict`, also `undefined` when the text has a placeholder the arguments do not supply.
   */
  lookup(locale: string, key: string, args: MessageArgs = {}, strict = false): string | undefined {
    const found = this.#find(locale, key);
    if (found === undefined) {
      this.#missing?.(locale, key);
      return undefined;
    }
    const m = found.message;
    let text: string;
    if (m.kind === "text") {
      text = m.text;
    } else {
      const cat = Object.hasOwn(args, "count") ? pluralCategory(found.lang, argText(args["count"])) : "other";
      text = m.forms[cat] ?? m.forms.other;
    }
    if (strict && placeholders(text).some((name) => !Object.hasOwn(args, name))) return undefined;
    return format(text, args);
  }

  /** The message for the key in the locale, or the key itself when no catalog has it. */
  message(locale: string, key: string, args: MessageArgs = {}): string {
    return this.lookup(locale, key, args) ?? key;
  }

  /** The messages of one locale, as a page renders them. */
  messages(locale: string): Messages {
    return new Messages(this, normalizeTag(locale) || DEFAULT_LOCALE);
  }
}

/** A bundle bound to one request's locale: what a page or a component reads its words from. */
export class Messages {
  readonly bundle: Bundle;
  /** The resolved locale, a tag the application supports; the document's `<html lang>`. */
  readonly locale: string;

  constructor(bundle: Bundle, locale: string) {
    this.bundle = bundle;
    this.locale = locale;
  }

  /** The message for the key, or the key itself when no catalog has it. */
  t(key: string, args: MessageArgs = {}): string {
    return this.bundle.message(this.locale, key, args);
  }

  /** Whether some catalog has the key for this locale, its language or English. */
  has(key: string): boolean {
    return this.bundle.has(this.locale, key);
  }

  /**
   * The text of a field error (i18n contract section 4): `validation.<code>` with the error's parameters, or
   * `message` (the error's own English text) when no catalog has that key or the text needs a parameter the
   * error did not carry.
   */
  validation(code: string, params: MessageArgs, message: string): string {
    return this.bundle.lookup(this.locale, `validation.${code}`, params, true) ?? message;
  }
}

/** Reads every `<tag>.json` of a directory (an application's `i18n/`) as one layer. */
export async function loadCatalogs(dir: string): Promise<Result<Layer, string>> {
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
  } catch (e) {
    return err(`i18n: ${(e as Error).message}`);
  }
  const layer = new Map<string, Catalog>();
  for (const name of names.sort()) {
    const parsed = parseCatalog(await readFile(path.join(dir, name), "utf8"));
    if (!parsed.ok) return err(`i18n: ${name}: ${parsed.error}`);
    layer.set(normalizeTag(name.slice(0, -".json".length)), parsed.value);
  }
  return ok(layer);
}

/** The languages the kit ships a catalog for (`ui-kit/messages/<tag>.json`). */
export const KIT_LANGUAGES = ["en", "af"] as const;

let kit: { layer: Layer; bundle: Bundle } | undefined;

function loadKit(): { layer: Layer; bundle: Bundle } {
  if (kit !== undefined) return kit;
  const layer = new Map<string, Catalog>();
  for (const tag of KIT_LANGUAGES) {
    // src/messages holds a byte copy of ui-kit/messages, read the same from src/ and dist/
    const text = readFileSync(new URL(`../src/messages/${tag}.json`, import.meta.url), "utf8");
    const parsed = parseCatalog(text);
    if (!parsed.ok) throw new Error(`i18n: the kit's ${tag}.json: ${parsed.error}`);
    layer.set(tag, parsed.value);
  }
  kit = { layer, bundle: new Bundle([layer]) };
  return kit;
}

/** The kit's catalogs, one per language. */
export function kitCatalogs(): Layer {
  return loadKit().layer;
}

/** The bundle of the kit's own messages; an application layers its own on top with {@link Bundle.with}. */
export function kitBundle(): Bundle {
  return loadKit().bundle;
}
