import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientId } from "@seroni/core";
import { SecretResolver, envSecretStore, isValidSecretName } from "../src/index.ts";

/* The runner of conformance/secrets/env.json: the prefix rule, the variable name and the lookup of the env driver. */

type Expect = Readonly<Record<string, unknown>>;
interface Lookup {
  readonly name: string;
  readonly prefix: string;
  readonly client: string;
  readonly secret: string;
  readonly expect: Expect;
}
export interface EnvVector {
  readonly description: string;
  readonly howToRun: string;
  readonly prefixes: readonly { readonly name: string; readonly prefix: string; readonly expect: Expect }[];
  readonly variables: readonly Lookup[];
  readonly finds: readonly (Lookup & { readonly environment: Readonly<Record<string, string>> })[];
}

/** The one member of an `expect`, which must be one of `allowed`. */
function only(e: Expect, ...allowed: readonly string[]): readonly [string, unknown] {
  const entries = Object.entries(e);
  assert.equal(entries.length, 1, `an expect has one member: ${JSON.stringify(e)}`);
  const [key, value] = entries[0]!;
  assert.ok(allowed.includes(key), `an expect this runner does not know: ${key}`);
  if (key === "variable" || key === "found") assert.equal(typeof value, "string");
  else if (key === "valid") assert.equal(typeof value, "boolean");
  else assert.equal(value, true);
  return [key, value];
}

async function lookup(c: Lookup, environment: Readonly<Record<string, string>>): Promise<readonly [string, unknown]> {
  if (!isValidSecretName(c.secret)) return ["invalidName", true];
  const resolver = new SecretResolver({ stores: { env: envSecretStore({ prefix: c.prefix, env: environment }) } });
  const res = await resolver.resolve(ClientId.of(c.client), c.secret);
  assert.ok(res.ok, JSON.stringify(res));
  switch (res.value.kind) {
    case "found":
      return ["found", res.value.value.reveal()];
    case "not-found":
      return ["notFound", true];
    case "refused":
      return ["refused", true];
  }
}

const upper = (s: string): string => s.toUpperCase().replaceAll("-", "_");

/** Registers the vector's cases as tests. */
export function envVectorSuite(v: EnvVector): void {
  describe("conformance/secrets/env.json", () => {
    it("has a description and no empty section", () => {
      assert.ok(v.description !== "" && v.howToRun !== "");
      assert.ok(v.prefixes.length > 0 && v.variables.length > 0 && v.finds.length > 0);
    });
    for (const c of v.prefixes) {
      it(`prefix: ${c.name}`, () => {
        const build = (): unknown => envSecretStore({ prefix: c.prefix, env: {} });
        if (only(c.expect, "valid")[1] === true) build();
        else assert.throws(build, /prefix/);
      });
    }
    for (const c of v.variables) {
      it(`variable: ${c.name}`, async () => {
        const [key, value] = only(c.expect, "variable", "refused", "invalidName");
        // a refusal is proved with the variable a lossy encoding would read set
        const set = key === "variable" ? String(value) : `${c.prefix}${upper(c.client)}__${upper(c.secret)}`;
        assert.equal((await lookup(c, { [set]: "x" }))[0], key === "variable" ? "found" : key);
      });
    }
    for (const c of v.finds) {
      it(`find: ${c.name}`, async () => {
        assert.deepEqual(await lookup(c, c.environment), only(c.expect, "found", "notFound", "refused", "invalidName"));
      });
    }
  });
}
