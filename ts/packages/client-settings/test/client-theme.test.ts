import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientId, err, ok, type Result } from "@seroni/core";
import { clientThemeProblem, tokenValuesCss, type ClientTheme } from "@seroni/theme";
import { ClientSettings, defineSetting, isRuleRefusedError, type SettingCodec } from "../src/index.ts";

// A client's theme is a client setting whose rule is clientThemeProblem (server-rendered UI contract section 18
// rule 9): a refused theme is never stored, and a stored one reads back as written. Ported from the Go fwui case
// TestAClientThemeIsAClientSettingWithItsRule. Go's setting reflects a struct to JSON; the TS setting takes the
// ClientTheme JSON form ({"tokens": {...}, "brand": {...}}) through a plain JSON codec.

const clientThemeCodec: SettingCodec<ClientTheme> = {
  name: "ClientTheme",
  decode(rawJson: string): Result<ClientTheme, string> {
    try {
      const v: unknown = JSON.parse(rawJson);
      return typeof v === "object" && v !== null && !Array.isArray(v) ? ok(v as ClientTheme) : err("a client theme is a JSON object");
    } catch {
      return err("not JSON");
    }
  },
  encode: (value) => ok(JSON.stringify(value)),
};

describe("a client theme as a client setting", () => {
  it("is a client setting with its rule: a refused theme is never stored, a stored one reads back as written", () => {
    const defined = defineSetting<ClientTheme>("ui.theme", clientThemeCodec, {});
    assert.ok(defined.ok, defined.ok ? "" : defined.error.message);
    const withRule = defined.value.withRule(clientThemeProblem);
    assert.ok(withRule.ok, withRule.ok ? "" : withRule.error.message);
    const setting = withRule.value;
    const client = ClientId.of("c1");
    const empty = ClientSettings.empty(client);

    const bad: ClientTheme = { tokens: { root: { "--primary": "url(x)" } } };
    const refused = empty.with(setting, bad);
    assert.ok(!refused.ok, "a refused theme was stored");
    assert.ok(isRuleRefusedError(refused.error));
    assert.equal(empty.isSet(setting), false);
    assert.deepEqual(empty.keys(), []);

    const good: ClientTheme = {
      tokens: { root: { "--primary": "#1d4ed8" }, dark: { "--primary": "#60a5fa" } },
      brand: { name: "Client One", logoUrl: "/brand/c1.png" },
    };
    const stored = empty.with(setting, good);
    assert.ok(stored.ok, stored.ok ? "" : stored.error.message);
    assert.equal(stored.value.isSet(setting), true);

    const read = stored.value.get(setting);
    assert.ok(read.ok, read.ok ? "" : read.error.message);
    assert.equal(tokenValuesCss(read.value.tokens ?? {}), tokenValuesCss(good.tokens ?? {}));
    assert.deepEqual(read.value.brand, good.brand);
  });
});
