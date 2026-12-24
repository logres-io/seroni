import { err, ok, type Result } from "@seroni/core";

// The page policy (server-rendered UI contract section 6 rule 1).

const HASH = /^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/;
const SOURCE = /^https:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:[1-9][0-9]{0,4})?$/;
const LOOPBACK_SOURCE = /^http:\/\/(localhost|127\.0\.0\.1)(:[1-9][0-9]{0,4})?$/;

export interface PagePolicyOptions {
  /** Script hashes, each `sha256-`, `sha384-` or `sha512-` and base64, without quotes. */
  readonly scriptHashes?: readonly string[];
  /** Extra `img-src` sources: https origins, optionally with one leading wildcard label. */
  readonly imageSources?: readonly string[];
  /** Extra `connect-src` sources (the push gateway's origin), by the image sources' rule. */
  readonly connectSources?: readonly string[];
  /**
   * Also take `http://localhost` and `http://127.0.0.1` (with a port) as connect sources: for an application
   * running in `local` or `test` only, set from its environment by its wiring. Never an image source.
   */
  readonly loopbackConnectSources?: boolean;
}

/** ASCII upper case lowered, nothing else. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

function extraSource(kind: "image" | "connect", s: string, loopback: boolean): Result<string, string> {
  const src = asciiLower(s);
  const isLoopback = LOOPBACK_SOURCE.test(src);
  // loopback is the option for connect sources; image sources are checked with false, so never plain http
  let good = SOURCE.test(src) || (loopback && isLoopback);
  if (good) {
    const i = src.lastIndexOf(":");
    if (i > "https".length) good = Number(src.slice(i + 1)) <= 65535;
  }
  if (!good && isLoopback && kind === "connect") {
    return err(
      `views: connect source ${JSON.stringify(s)} is plain http on a loopback host, which the policy takes only for an application running in local or test (loopbackConnectSources)`,
    );
  }
  if (!good) {
    return err(
      `views: ${kind} source ${JSON.stringify(s)} must be an https origin, https://host or https://host:port, optionally with one leading wildcard label (https://*.example.org), with nothing after the host or port`,
    );
  }
  return ok(src);
}

function sourceList(directive: string, kind: "image" | "connect", sources: readonly string[], loopback: boolean): Result<string, string> {
  const seen: string[] = [];
  for (const s of sources) {
    const src = extraSource(kind, s, loopback);
    if (!src.ok) return src;
    if (!seen.includes(src.value)) seen.push(src.value);
  }
  return ok([directive, ...seen].join(" "));
}

/**
 * The island scripts that write a `<style>` element: CodeMirror for its layout and Mermaid into its
 * drawing. Without it the editor has no form and a diagram is black shapes.
 */
const STYLE_SCRIPTS: readonly string[] = ["fc-code-editor.js", "fc-diagram.js"];

/**
 * The policy of a document that loads these island scripts (contract section 6 rule 1, amended
 * 2026-12-24): with the code editor or the diagram script `style-src` also takes `'unsafe-inline'`,
 * and nothing else changes.
 */
export function policyForScripts(policy: string, scripts: readonly string[]): string {
  if (!scripts.some((s) => STYLE_SCRIPTS.includes(s))) return policy;
  return policy.replace("; style-src 'self';", "; style-src 'self' 'unsafe-inline';");
}

/**
 * The `Content-Security-Policy` of a document, exactly as the contract writes it; with no hash and no extra source
 * it is the base policy byte for byte. A malformed hash or source is refused (a build error).
 */
export function pagePolicy(opts: PagePolicyOptions = {}): Result<string, string> {
  let script = "script-src 'self' 'unsafe-eval'";
  for (const h of opts.scriptHashes ?? []) {
    if (!HASH.test(h)) return err("views: a script hash must be sha256-, sha384- or sha512- followed by base64, without quotes");
    script += ` '${h}'`;
  }
  const img = sourceList("img-src 'self' data:", "image", opts.imageSources ?? [], false);
  if (!img.ok) return img;
  const connect = sourceList("connect-src 'self'", "connect", opts.connectSources ?? [], opts.loopbackConnectSources === true);
  if (!connect.ok) return connect;
  return ok(
    `default-src 'self'; ${script}; style-src 'self'; style-src-attr 'unsafe-inline'; ${img.value}; font-src 'self'; ` +
      `${connect.value}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
  );
}
