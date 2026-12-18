import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Bundle,
  KIT_LANGUAGES,
  LocaleResolver,
  argText,
  kitBundle,
  kitCatalogs,
  loadCatalogs,
  normalizeTag,
  parseAcceptLanguage,
  parseCatalog,
  placeholders,
  type Catalog,
  type Message,
} from "../src/index.ts";

function catalog(json: string): Catalog {
  const c = parseCatalog(json);
  if (!c.ok) throw new Error(c.error);
  return c.value;
}

describe("catalogs", () => {
  it("refuse what the contract refuses", () => {
    const refused: Record<string, string> = {
      "not JSON": "{",
      "not an object": `["a"]`,
      "key without a namespace": `{"hello": "x"}`,
      "key with a space": `{"kit.a b": "x"}`,
      "upper-case namespace": `{"Kit.a": "x"}`,
      "number message": `{"kit.a": 1}`,
      "null message": `{"kit.a": null}`,
      "plural without other": `{"kit.a": {"one": "x"}}`,
      "unknown category": `{"kit.a": {"few2": "x", "other": "y"}}`,
      "plural of numbers": `{"kit.a": {"other": 1}}`,
    };
    for (const [name, src] of Object.entries(refused)) assert.equal(parseCatalog(src).ok, false, name);
    const c = catalog(`{"kit.a": "A", "validation.TOO_SHORT": "x", "app.x-y_z.k": {"one": "1", "other": "n"}}`);
    assert.equal(c.size, 3);
    assert.deepEqual(c.get("app.x-y_z.k"), { kind: "plural", forms: { one: "1", other: "n" } });
  });

  it("load an application's directory as one layer, tags normalised", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "seroni-i18n-"));
    try {
      await writeFile(path.join(dir, "af_za.json"), `{"app.hi": "Hallo"}`);
      await writeFile(path.join(dir, "en.json"), `{"app.hi": "Hello"}`);
      await writeFile(path.join(dir, "README.md"), "not a catalog");
      const layer = await loadCatalogs(dir);
      assert.ok(layer.ok);
      assert.deepEqual([...layer.value.keys()].sort(), ["af-ZA", "en"]);
      await writeFile(path.join(dir, "zu.json"), `{"hello": "x"}`);
      const bad = await loadCatalogs(dir);
      assert.ok(!bad.ok && bad.error.includes("zu.json"));
      assert.equal((await loadCatalogs(path.join(dir, "none"))).ok, false);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("a bundle", () => {
  const kit = new Map([
    ["en", catalog(`{"kit.a": "A", "kit.b": "B", "kit.c": "C"}`)],
    ["af", catalog(`{"kit.a": "A-af"}`)],
    ["af-ZA", catalog(`{"kit.b": "B-af-ZA"}`)],
  ]);
  const app = new Map([["en", catalog(`{"kit.a": "A-app", "app.x": "X"}`)]]);

  it("falls back from the tag to its language to English", () => {
    const b = new Bundle([kit]);
    assert.equal(b.message("af-ZA", "kit.b"), "B-af-ZA");
    assert.equal(b.message("af-za", "kit.a"), "A-af");
    assert.equal(b.message("af-ZA", "kit.c"), "C");
    assert.equal(b.message("fr", "kit.a"), "A");
    assert.equal(b.message("", "kit.a"), "A");
  });

  it("lets an application's layer override the kit, but not the kit's language for that language's reader", () => {
    const b = new Bundle([kit]).with(app);
    assert.equal(b.message("en", "kit.a"), "A-app");
    assert.equal(b.message("af", "kit.a"), "A-af");
    assert.equal(b.message("af", "app.x"), "X");
    assert.deepEqual(b.languages(), ["af", "af-ZA", "en"]);
  });

  it("renders a key no catalog has as the key, and reports it", () => {
    const missing: string[] = [];
    const b = new Bundle([kit]).onMissing((locale, key) => missing.push(`${locale} ${key}`));
    assert.equal(b.message("af", "kit.nope"), "kit.nope");
    assert.equal(b.lookup("af", "kit.nope"), undefined);
    assert.equal(b.has("af", "kit.nope"), false);
    assert.deepEqual(missing, ["af kit.nope", "af kit.nope"]);
  });

  it("binds a locale for a page, falling back to English for none", () => {
    const b = new Bundle([kit]);
    assert.equal(b.messages("af-za").locale, "af-ZA");
    assert.equal(b.messages("not a tag").locale, "en");
    assert.equal(b.messages("af").t("kit.a"), "A-af");
    assert.equal(b.messages("af").has("kit.c"), true);
  });

  it("falls back to the error's own message when the text needs a parameter it did not get", () => {
    const b = new Bundle([new Map([["en", catalog(`{"validation.TOO_SHORT": "at least {min}", "validation.X": "plain"}`)]])]);
    const m = b.messages("en");
    assert.equal(m.validation("TOO_SHORT", { min: 3 }, "own"), "at least 3");
    assert.equal(m.validation("TOO_SHORT", {}, "own"), "own");
    assert.equal(m.validation("X", {}, "own"), "plain");
    assert.equal(m.validation("NONE", {}, "own"), "own");
  });
});

describe("arguments", () => {
  it("are written as plain decimal text", () => {
    assert.equal(argText(3), "3");
    assert.equal(argText(1.5), "1.5");
    assert.equal(argText(-0.25), "-0.25");
    assert.equal(argText(1e21), "1000000000000000000000");
    assert.equal(argText(1.5e-7), "0.00000015");
    assert.equal(argText(12345678901234567890n), "12345678901234567890");
    assert.equal(argText(null), "");
    assert.equal(argText(undefined), "");
    assert.equal(argText({ toString: () => "12.50" }), "12.50");
  });
});

describe("locales", () => {
  it("are matched on the full tag, then the language; en is always supported", () => {
    const r = new LocaleResolver({ supported: ["af-ZA", "zu"] });
    const cases: Record<string, string | undefined> = {
      "af-ZA": "af-ZA",
      af: "af-ZA",
      "af-NA": "af-ZA",
      "zu-ZA": "zu",
      "en-GB": "en",
      xx: undefined,
      "": undefined,
    };
    for (const [input, want] of Object.entries(cases)) assert.equal(r.match(input), want, input);
    assert.deepEqual(r.supported, ["af-ZA", "zu", "en"]);
  });

  it("read the user and tenant functions of whatever the application resolves from", () => {
    const r = new LocaleResolver<{ headers: Headers; userLocale: string }>({ supported: ["en", "af"], user: (q) => q.userLocale });
    assert.equal(r.resolve({ headers: new Headers(), userLocale: "af-ZA" }), "af");
  });

  it("normalise tags and refuse what is not one", () => {
    assert.equal(normalizeTag("EN_latn_za"), "en-Latn-ZA");
    assert.equal(normalizeTag(" zh-hant-TW "), "zh-Hant-TW");
    for (const bad of ["e", "engl", "1a", "en--za", "en-toolongsubtag", "en-z@"]) assert.equal(normalizeTag(bad), "", bad);
    assert.deepEqual(parseAcceptLanguage("af;q=0.5, en;Q=0.9, *;q=1, zu;q=0.1, xx;q=inf, ;q=1"), ["en", "af", "zu"]);
  });

  it("read a quality by RFC 9110's grammar only", () => {
    const kept = (q: string): boolean => parseAcceptLanguage(`af;q=${q}`).length === 1;
    for (const good of ["1", "1.", "1.000", "0.5", "0.123", "0.001"]) assert.ok(kept(good), good);
    for (const bad of ["0", "0.", "0.000", "1.001", "0.1234", "1e-1", "+0.5", ".5", "nan", "NaN", "0x1p-1", "inf", "2", "-0.5", ""]) {
      assert.ok(!kept(bad), bad);
    }
  });
});

describe("the kit's own catalogs", () => {
  const cats = kitCatalogs();
  const en = cats.get("en");

  it("are the languages ui-kit/messages ships", () => {
    const own = readdirSync(fileURLToPath(new URL("../src/messages/", import.meta.url)));
    assert.deepEqual([...KIT_LANGUAGES].sort(), own.map((f) => f.replace(/\.json$/, "")).sort());
    assert.ok(en !== undefined && en.size > 0);
    assert.equal(kitBundle().messages("af").t("validation.NOT_NULL") !== "validation.NOT_NULL", true);
  });

  const names = (m: Message): string[] =>
    [...new Set((m.kind === "text" ? [m.text] : Object.values(m.forms)).flatMap((t) => placeholders(t)))].sort();

  it("are consistent: every key is in English, as plural or not, with English's placeholders", () => {
    assert.ok(en !== undefined);
    for (const [tag, c] of cats) {
      for (const [key, m] of c) {
        const e = en.get(key);
        assert.ok(e !== undefined, `${tag}: ${key} is not in en`);
        if (tag === "en") continue;
        assert.equal(m.kind, e.kind, `${tag}: ${key} is plural in one of en and ${tag} only`);
        assert.deepEqual(names(m), names(e), `${tag}: ${key} has other placeholders than English`);
      }
    }
  });

  it("have a message for every validation code", () => {
    for (const code of ["NOT_NULL", "NOT_BLANK", "TOO_SHORT", "TOO_LONG", "PATTERN", "OUT_OF_RANGE", "SIZE", "NOT_ONE_OF"]) {
      for (const [tag, c] of cats) assert.ok(c.has(`validation.${code}`), `${tag} lacks validation.${code}`);
    }
  });

  it("report the English keys another catalog has not translated (a report, not a failure)", (t) => {
    assert.ok(en !== undefined);
    for (const [tag, c] of cats) {
      if (tag === "en") continue;
      const missing = [...en.keys()].filter((k) => !c.has(k)).sort();
      t.diagnostic(`${tag}: ${en.size - missing.length} of ${en.size} keys translated; untranslated: [${missing.join(" ")}]`);
    }
  });
});
