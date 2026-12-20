import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conformancePath, readConformanceText } from "@seroni/testing";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  Bundle,
  LocaleResolver,
  format,
  parseCatalog,
  placeholders,
  pluralCategory,
  type Catalog,
  type Layer,
  type MessageArgs,
} from "../src/index.ts";

// conformance/i18n/cases.json (i18n contract sections 2 to 4): lookup and fallback over layered catalogs,
// placeholders, plural categories, locale resolution and validation texts. A number is the text it was
// written with, so the vector is read with each number's source text.

type Args = Record<string, string>;
interface Vector {
  layers: Record<string, unknown>[];
  lookup: { locale: string; key: string; args: Args; expect: string }[];
  format: { text: string; args: Args; expect: string }[];
  placeholders: { text: string; expect: string[] }[];
  plurals: { lang: string; count: string; expect: string }[];
  resolve: { supported: string[]; user: string | null; tenant: string | null; acceptLanguage: string | null; expect: string }[];
  validation: { locale: string; code: string; params: Args; message: string; expect: string }[];
}

const vector = JSON.parse(readConformanceText("i18n/cases.json"), (_k, v: unknown, ctx?: { source?: string }) =>
  typeof v === "number" ? (ctx?.source ?? String(v)) : v,
) as Vector;

function bundleOf(v: Vector): Bundle {
  const layers: Layer[] = v.layers.map((l) => {
    const layer = new Map<string, Catalog>();
    for (const [tag, raw] of Object.entries(l)) {
      const c = parseCatalog(JSON.stringify(raw));
      if (!c.ok) throw new Error(`catalog ${tag}: ${c.error}`);
      layer.set(tag, c.value);
    }
    return layer;
  });
  return new Bundle(layers);
}

const request = (acceptLanguage: string | null): Request =>
  new Request("http://localhost/", acceptLanguage === null ? {} : { headers: { "Accept-Language": acceptLanguage } });

describe("conformance/i18n/cases.json", () => {
  const b = bundleOf(vector);

  it("lookup", () => {
    assert.ok(vector.lookup.length > 0);
    for (const c of vector.lookup) assert.equal(b.message(c.locale, c.key, c.args), c.expect, JSON.stringify(c));
  });

  it("format and placeholders", () => {
    assert.ok(vector.format.length > 0 && vector.placeholders.length > 0);
    for (const c of vector.format) assert.equal(format(c.text, c.args), c.expect, JSON.stringify(c));
    for (const c of vector.placeholders) assert.deepEqual(placeholders(c.text), c.expect, JSON.stringify(c));
  });

  it("plurals", () => {
    assert.ok(vector.plurals.length > 0);
    for (const c of vector.plurals) assert.equal(pluralCategory(c.lang, c.count), c.expect, JSON.stringify(c));
  });

  it("resolve", () => {
    assert.ok(vector.resolve.length > 0);
    for (const c of vector.resolve) {
      const { user, tenant } = c;
      const r = new LocaleResolver({
        supported: c.supported,
        ...(user === null ? {} : { user: () => user }),
        ...(tenant === null ? {} : { tenant: () => tenant }),
      });
      assert.equal(r.resolve(request(c.acceptLanguage)), c.expect, JSON.stringify(c));
    }
  });

  it("validation", () => {
    assert.ok(vector.validation.length > 0);
    for (const c of vector.validation) {
      assert.equal(b.messages(c.locale).validation(c.code, c.params as MessageArgs, c.message), c.expect, JSON.stringify(c));
    }
  });
});

describe("the kit's catalogs", () => {
  it("are a byte copy of ui-kit/messages, every file of it", () => {
    const shared = path.join(path.dirname(conformancePath("x")), "..", "ui-kit", "messages");
    const own = fileURLToPath(new URL("../src/messages/", import.meta.url));
    const files = readdirSync(shared).filter((f) => f.endsWith(".json")).sort();
    assert.deepEqual(readdirSync(own).sort(), files, "src/messages has exactly the files of ui-kit/messages");
    for (const f of files) {
      assert.ok(readFileSync(path.join(own, f)).equals(readFileSync(path.join(shared, f))), `${f} differs from ui-kit/messages: copy it again`);
    }
  });
});
