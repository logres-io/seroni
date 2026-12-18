import assert from "node:assert/strict";
import { test } from "node:test";
import { pagePolicy } from "../src/csp.ts";
import { WANT_CSP } from "./want-csp.ts";

// The accepted and refused lists are Go's (go/ui/views/views_test.go).


const policy = (opts: Parameters<typeof pagePolicy>[0]): string => {
  const r = pagePolicy(opts);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

const IMAGE_ACCEPTED: readonly (readonly [readonly string[], string])[] = [
  [[], "img-src 'self' data:"],
  [["https://tile.openstreetmap.org"], "img-src 'self' data: https://tile.openstreetmap.org"],
  [
    ["https://tile.openstreetmap.org", "https://tiles.example.org", "https://cdn.example.net"],
    "img-src 'self' data: https://tile.openstreetmap.org https://tiles.example.org https://cdn.example.net",
  ],
  [["https://*.tile.openstreetmap.org"], "img-src 'self' data: https://*.tile.openstreetmap.org"],
  [["https://tiles.example.org:8443"], "img-src 'self' data: https://tiles.example.org:8443"],
  [["https://*.example.org:443"], "img-src 'self' data: https://*.example.org:443"],
  [["https://localhost:65535", "https://192.168.0.10:1"], "img-src 'self' data: https://localhost:65535 https://192.168.0.10:1"],
  [["https://tile-1.example.org"], "img-src 'self' data: https://tile-1.example.org"],
  [["HTTPS://Tile.OpenStreetMap.ORG"], "img-src 'self' data: https://tile.openstreetmap.org"],
  [["https://b.example.org", "https://a.example.org", "https://b.example.org", "HTTPS://A.example.org"], "img-src 'self' data: https://b.example.org https://a.example.org"],
];

const SOURCES_REFUSED = [
  "", "*", "https:", "https://", "https:/tile.example.org", "data:", "blob:", "'self'", "'none'",
  "http://tile.example.org", "wss://tile.example.org", "tile.example.org", "//tile.example.org",
  "https://tile.example.org/", "https://tile.example.org/tiles/{z}/{x}/{y}.png", "https://tile.example.org?x=1",
  "https://tile.example.org#x", "https://user@tile.example.org", "https://user:pw@tile.example.org",
  " https://tile.example.org", "https://tile.example.org ", "https://tile.example .org", "https://tile.example.org\t",
  "https://tile.example.org\n", "'https://tile.example.org'", `"https://tile.example.org"`,
  "https://a.example.org,https://b.example.org", "https://a.example.org;", "https://a.example.org; script-src *",
  "https://*", "https://*.", "https://*.*.example.org", "https://a.*.example.org", "https://*example.org",
  "https://tile.example.org:", "https://tile.example.org:0", "https://tile.example.org:080",
  "https://tile.example.org:65536", "https://tile.example.org:99999", "https://tile.example.org:*",
  "https://tile..example.org", "https://.example.org", "https://example.org.", "https://tile_1.example.org",
  "https://[::1]", "https://tile.\u212Aexample.org", "https://til\u00e9.example.org",
];

test("the base policy, and script hashes", () => {
  assert.equal(policy({}), WANT_CSP);
  assert.ok(policy({ scriptHashes: ["sha256-abc=", "sha384-A+b/c==", "sha512-xyz"] }).includes(
    "script-src 'self' 'unsafe-eval' 'sha256-abc=' 'sha384-A+b/c==' 'sha512-xyz'; style-src 'self';",
  ));
  for (const bad of ["", "not a hash", "sha256-", "sha256-a b", "'sha256-abc='", "sha1-abc=", "sha256-abc===", "sha256-ab';"]) {
    assert.equal(pagePolicy({ scriptHashes: [bad] }).ok, false, bad);
  }
});

test("image sources widen only img-src", () => {
  for (const [sources, img] of IMAGE_ACCEPTED) {
    assert.equal(policy({ imageSources: sources }), WANT_CSP.replace("img-src 'self' data:", img), sources.join(" "));
  }
  const both = policy({ scriptHashes: ["sha256-abc="], imageSources: ["https://tile.openstreetmap.org"] });
  assert.ok(both.includes("'unsafe-eval' 'sha256-abc='; style-src"));
  assert.ok(both.includes("; img-src 'self' data: https://tile.openstreetmap.org; font-src 'self';"));
});

test("connect sources widen only connect-src", () => {
  for (const [sources, img] of IMAGE_ACCEPTED) {
    assert.equal(policy({ connectSources: sources }), WANT_CSP.replace("connect-src 'self'", img.replace("img-src 'self' data:", "connect-src 'self'")));
  }
});

test("sources outside the rule are refused, each on its own", () => {
  for (const bad of SOURCES_REFUSED) {
    const img = pagePolicy({ imageSources: ["https://ok.example.org", bad] });
    assert.ok(!img.ok && img.error.includes("image source") && img.error.includes("https origin"), JSON.stringify(bad));
    const con = pagePolicy({ connectSources: ["https://ok.example.org", bad] });
    assert.ok(!con.ok && con.error.includes("connect source") && con.error.includes("https origin"), JSON.stringify(bad));
  }
});

test("loopback connect sources are taken only with the option", () => {
  const accepted = [
    ["http://localhost", "http://localhost"],
    ["http://localhost:8080", "http://localhost:8080"],
    ["http://127.0.0.1", "http://127.0.0.1"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080"],
    ["http://localhost:1", "http://localhost:1"],
    ["http://localhost:65535", "http://localhost:65535"],
    ["HTTP://LocalHost:8080", "http://localhost:8080"],
  ];
  for (const [source = "", want = ""] of accepted) {
    assert.equal(policy({ connectSources: [source], loopbackConnectSources: true }), WANT_CSP.replace("connect-src 'self'", `connect-src 'self' ${want}`));
    const without = pagePolicy({ connectSources: ["https://ok.example.org", source] });
    assert.ok(!without.ok && without.error.includes("connect source") && without.error.includes("local or test"), source);
    const img = pagePolicy({ imageSources: [source], loopbackConnectSources: true });
    assert.ok(!img.ok && img.error.includes("image source"), source);
  }
  const refused = [
    "http://[::1]", "http://[::1]:8080", "http://::1", "http://[0:0:0:0:0:0:0:1]:8080",
    "http://platform.example.com", "http://platform.example.com:8080", "http://localhost.example.com", "http://sub.localhost",
    "http://*.localhost", "http://*", "http://127.0.0.2:8080", "http://127.1", "http://0.0.0.0:8080", "http://10.0.0.1",
    "http://2130706433", "http://127.0.0.1.example.com",
    "http://localhost:0", "http://localhost:65536", "http://localhost:99999", "http://localhost:", "http://localhost:80a",
    "http://localhost/", "http://localhost:8080/", "http://localhost:8080/api", "http://localhost?x=1", "http://localhost#x",
    "http://user@localhost", "http://user:pw@localhost:8080", "http://localhost@evil.example",
    "http://localhost:8080 http://evil.example", "http://localhost; script-src *", " http://localhost", "http://localhost\n",
    "http:", "http://", "ws://localhost:8080", "localhost:8080", "//localhost:8080",
  ];
  for (const bad of [...refused, ...SOURCES_REFUSED]) {
    assert.equal(pagePolicy({ connectSources: ["http://localhost:8080", bad], loopbackConnectSources: true }).ok, false, JSON.stringify(bad));
  }
  for (const [sources] of IMAGE_ACCEPTED) {
    assert.equal(policy({ connectSources: sources, loopbackConnectSources: true }), policy({ connectSources: sources }));
  }
  assert.equal(policy({ loopbackConnectSources: true }), WANT_CSP);
  assert.equal(
    policy({ connectSources: ["http://localhost:8080", "https://platform.example.com", "HTTP://LOCALHOST:8080", "http://127.0.0.1:8080"], loopbackConnectSources: true }),
    WANT_CSP.replace("connect-src 'self'", "connect-src 'self' http://localhost:8080 https://platform.example.com http://127.0.0.1:8080"),
  );
});
