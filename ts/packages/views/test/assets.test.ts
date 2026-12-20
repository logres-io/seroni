import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { conformancePath } from "@seroni/testing";
import {
  Assets,
  CODE_EDITOR_SHA256,
  DATASTAR_SHA256,
  DIAGRAM_SHA256,
  MERMAID_SHA256,
  MODULE_FILES,
  PUSH_SHA256,
  SPRITE_ALIAS_PATH,
  type AssetsOptions,
} from "../src/assets.ts";

const SHARED = path.join(path.dirname(conformancePath("README.md")), "..", "java", "seroni-ui", "src", "main", "resources", "fw-ui");
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

function load(opts: AssetsOptions = {}): Assets {
  const r = Assets.load(opts);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

const get = (a: Assets, url: string, headers: Record<string, string> = {}, method = "GET"): Response => {
  const res = a.serve(new Request(`http://h${url}`, { method, headers }));
  if (res === undefined) throw new Error(`not served: ${url}`);
  return res;
};

test("every file is a byte copy of the shared file", () => {
  for (const name of MODULE_FILES) {
    const copy = readFileSync(new URL(`../src/assets/${name}`, import.meta.url));
    const shared = readFileSync(path.join(SHARED, name));
    assert.ok(copy.equals(shared), `src/assets/${name} differs from java/seroni-ui/src/main/resources/fw-ui/${name}: copy it again`);
  }
});

test("the pinned files have their pinned hashes", () => {
  const a = load();
  for (const [name, want] of [
    ["datastar.js", DATASTAR_SHA256],
    ["mermaid.min.js", MERMAID_SHA256],
    ["fc-code-editor.js", CODE_EDITOR_SHA256],
    ["fc-diagram.js", DIAGRAM_SHA256],
    ["fc-push.js", PUSH_SHA256],
  ] as const) {
    assert.equal(sha256(a.content(name) as Uint8Array), want, name);
  }
});

test("every third-party file travels with its notice, and no platform code", () => {
  const names = load().names();
  for (const n of MODULE_FILES) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("fc-webauthn.js"));
});

test("URLs carry the first 12 hex of the content hash", () => {
  const a = load();
  const body = a.content("kit.css") as Uint8Array;
  assert.equal(a.url("kit.css"), `/fw-ui/kit.css?v=${sha256(body).slice(0, 12)}`);
  assert.equal(a.url("datastar.js"), `/fw-ui/datastar.js?v=${DATASTAR_SHA256.slice(0, 12)}`);
  assert.equal(a.spriteUrl(), "/fw-ui/lucide-sprite.svg");
  assert.throws(() => a.url("nope.js"), /unknown asset nope\.js/);
  assert.equal(load({ prefix: "/static/ui/" }).url("kit.css").startsWith("/static/ui/kit.css?v="), true);
  for (const bad of ["", "/", "fw-ui/", "/fw-ui", "/a?b/", "/a#/", "/a b/", "/a\\b/"]) assert.equal(Assets.load({ prefix: bad }).ok, false, bad);
});

test("serving: types, a year's cache with the version, an hour without, ETag and length", async () => {
  const a = load();
  const body = a.content("datastar.js") as Uint8Array;
  const r = get(a, a.url("datastar.js"));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Content-Type"), "text/javascript; charset=utf-8");
  assert.equal(r.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(r.headers.get("ETag"), `"${DATASTAR_SHA256.slice(0, 32)}"`);
  assert.equal(r.headers.get("Content-Length"), String(body.byteLength));
  assert.equal(r.headers.get("Content-Encoding"), null);
  assert.equal(r.headers.get("Vary"), null, "no compression, no Vary");
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(Buffer.from(body)));
  assert.equal(get(a, "/fw-ui/datastar.js").headers.get("Cache-Control"), "public, max-age=3600, must-revalidate");
  assert.equal(get(a, "/fw-ui/kit.css").headers.get("Content-Type"), "text/css; charset=utf-8");
  assert.equal(get(a, "/fw-ui/lucide-sprite.svg").headers.get("Content-Type"), "image/svg+xml");
  assert.equal(get(a, "/fw-ui/LICENSE-lucide.txt").headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(get(a, "/fw-ui/LICENSE-datastar.md").headers.get("Content-Type"), "text/plain; charset=utf-8");
  const head = get(a, a.url("datastar.js"), {}, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Length"), String(body.byteLength));
  assert.equal(await head.text(), "");
});

test("conditional requests answer 304 for the tag, its weak form or *", async () => {
  const a = load();
  const tag = `"${DATASTAR_SHA256.slice(0, 32)}"`;
  for (const [name, header] of Object.entries({
    exact: tag,
    weak: `W/${tag}`,
    star: "*",
    "in a list": `"nope", ${tag}, "other"`,
    "weak list": `"a",W/${tag}`,
    "with spaces": `  ${tag}  `,
  })) {
    const r = get(a, a.url("datastar.js"), { "If-None-Match": header });
    assert.equal(r.status, 304, name);
    assert.equal(await r.text(), "", name);
    assert.equal(r.headers.get("ETag"), tag, name);
    assert.equal(r.headers.get("Cache-Control"), "public, max-age=31536000, immutable", name);
  }
  for (const [name, header] of Object.entries({ "other tag": `"0000"`, "prefix of the tag": `${tag.slice(0, 10)}"`, empty: "" })) {
    assert.equal(get(a, a.url("datastar.js"), { "If-None-Match": header }).status, 200, name);
  }
});

test("the sprite answers at its alias too", async () => {
  const a = load();
  const r = get(a, SPRITE_ALIAS_PATH);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Content-Type"), "image/svg+xml");
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(Buffer.from(a.content("lucide-sprite.svg") as Uint8Array)));
});

test("unknown files are 404, other methods 405, other paths not this handler's", () => {
  const a = load();
  assert.equal(get(a, "/fw-ui/nope.js").status, 404);
  const post = get(a, "/fw-ui/kit.css", {}, "POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("Allow"), "GET, HEAD");
  for (const p of ["/other/kit.css", "/fw-ui/", "/fw-ui/a/kit.css", "/fw-uikit.css"]) {
    assert.equal(a.serve(new Request(`http://h${p}`)), undefined, p);
  }
});

test("added files are served beside the module's; a bad or clashing name is refused", async () => {
  const a = load({ files: [{ name: "app.css", body: ".x{color:red}" }, { name: "logo.png", body: new Uint8Array([1, 2, 3]) }] });
  assert.equal(await get(a, a.url("app.css")).text(), ".x{color:red}");
  assert.equal(get(a, a.url("logo.png")).headers.get("Content-Type"), "image/png");
  for (const name of ["", "a/b.css", "a\\b.css", ".", "..", "kit.css"]) {
    assert.equal(Assets.load({ files: [{ name, body: "x" }] }).ok, false, name);
  }
  assert.equal(Assets.load({ files: [{ name: "a.css", body: "x" }, { name: "a.css", body: "y" }] }).ok, false);
});

test("names are sorted and content is a copy", () => {
  const a = load();
  const names = a.names();
  assert.deepEqual(names, [...names].sort());
  names.push("x");
  assert.ok(!a.names().includes("x"));
  const c = a.content("kit.css") as Uint8Array;
  c[0] = 0;
  assert.notEqual((a.content("kit.css") as Uint8Array)[0], 0);
});

test("the sprite's icons are known", () => {
  const a = load();
  assert.equal(a.hasIcon("x"), true);
  assert.equal(a.hasIcon("check"), true);
  assert.equal(a.hasIcon("no-such-icon"), false);
});

test("with compression a compressible file is served br or gzip, once per coding, with a variant tag", async () => {
  const a = load({ compression: true });
  const body = a.content("kit.css") as Uint8Array;
  const tag = get(a, a.url("kit.css")).headers.get("ETag") as string;
  for (const [ae, coding, sfx, decode] of [
    ["gzip, deflate, br, zstd", "br", "-br", brotliDecompressSync],
    ["gzip", "gzip", "-gz", gunzipSync],
  ] as const) {
    const r = get(a, a.url("kit.css"), { "Accept-Encoding": ae });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("Content-Encoding"), coding);
    assert.equal(r.headers.get("Vary"), "Accept-Encoding");
    assert.equal(r.headers.get("ETag"), `${tag.slice(0, -1)}${sfx}"`);
    // the 304 matches the variant's tag, and the plain tag too
    assert.equal(get(a, a.url("kit.css"), { "Accept-Encoding": ae, "If-None-Match": r.headers.get("ETag") as string }).status, 304);
    const plain = get(a, a.url("kit.css"), { "Accept-Encoding": ae, "If-None-Match": tag });
    assert.equal(plain.status, 304);
    assert.equal(plain.headers.get("ETag"), tag);
    assert.ok(decode(Buffer.from(await r.arrayBuffer())).equals(Buffer.from(body)), coding);
  }
  const id = get(a, a.url("kit.css"));
  assert.equal(id.headers.get("Content-Encoding"), null);
  assert.equal(id.headers.get("Vary"), "Accept-Encoding");
  assert.equal(id.headers.get("Content-Length"), String(body.byteLength));
});

test("without compression nothing is encoded; never for a type that is not compressible", () => {
  const a = load();
  assert.equal(get(a, a.url("kit.css"), { "Accept-Encoding": "br" }).headers.get("Content-Encoding"), null);
  const c = load({ compression: true });
  const txt = get(c, c.url("LICENSE-lucide.txt"), { "Accept-Encoding": "br" });
  assert.equal(txt.headers.get("Content-Encoding"), null);
  assert.equal(txt.headers.get("Vary"), null);
});

test("compression only when it makes the file smaller", () => {
  const a = load({ compression: true, files: [{ name: "tiny.js", body: "x" }] });
  const r = get(a, a.url("tiny.js"), { "Accept-Encoding": "br" });
  assert.equal(r.headers.get("Content-Encoding"), null);
  assert.equal(r.headers.get("Vary"), "Accept-Encoding");
  assert.equal(r.headers.get("Content-Length"), "1");
});
