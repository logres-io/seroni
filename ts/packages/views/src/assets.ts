import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { err, ok, type Result } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import { addVary, compressible, encode, negotiate, variantTag, type Coding } from "./compress.ts";

// The static files of the server-rendered UI (contract section 4): the kit's stylesheet, Datastar, the icon
// sprite and the islands, each read once, named by a versioned URL, and served with an ETag and a year's cache.

export const DEFAULT_ASSET_PREFIX = "/fw-ui/";
/** The sprite also answers here: the path the specs and fixtures use. */
export const SPRITE_ALIAS_PATH = "/icons/lucide-sprite.svg";
export const SPRITE_NAME = "lucide-sprite.svg";
export const DATASTAR_VERSION = "1.0.5";
export const DATASTAR_SHA256 = "7380e0344b7f937d80ad70ededa1c28578173157ee4748be1850991491d911fd";
export const MERMAID_VERSION = "12.3.0";
export const MERMAID_SHA256 = "336df803d87a38b70a01e736e666c8f7601d2ce42f5e47c8fafe5d721074b9a3";
export const CODE_EDITOR_SHA256 = "409b5b50e1544b21cbc07b7d5a9bd36c8ac9fe2e5cbd29cf904b683278b49367";
export const DIAGRAM_SHA256 = "a2e44d19efabcc50964f8fbaeb7da7d43e3c553864e3bb94ba185c75ca23945c";
export const PUSH_SHA256 = "dc9369c2148d596f333cc003f87579fb21119d19a5ca980411ee8e6b273c7d2f";

/**
 * The module's files: a byte copy, in src/assets, of the shared files under
 * java/seroni-ui/src/main/resources/fw-ui (the list go/internal/conformance/shared-files.txt copies for Go).
 */
export const MODULE_FILES = [
  "kit.css",
  "datastar.js",
  SPRITE_NAME,
  "fc-code-editor.js",
  "fc-diagram.js",
  "fc-push.js",
  "mermaid.min.js",
  "LICENSE-datastar.md",
  "LICENSE-lucide.txt",
  "LICENSE-mermaid.md",
  "LICENSE-codemirror.md",
  "KIT-THIRD-PARTY-NOTICES.md",
] as const;

/** A file an application adds (its theme, its own stylesheet): a plain name and the bytes. */
export interface AssetFile {
  readonly name: string;
  readonly body: Uint8Array | string;
}

export interface AssetsOptions {
  /** Where the files are served: starts and ends with `/`; default `/fw-ui/`. */
  readonly prefix?: string;
  /** The application's own files, served beside the module's. */
  readonly files?: readonly AssetFile[];
  /** Compress CSS, JavaScript and SVG once per coding (Brotli 9, gzip 9), by the first request that asks. */
  readonly compression?: boolean;
}

interface File {
  readonly body: Uint8Array;
  readonly contentType: string;
  /** Quoted, the first 32 hex of the sha256. */
  readonly etag: string;
  /** The first 12 hex. */
  readonly version: string;
  /** Per coding: undefined until first asked, null when the compressed body is not smaller. */
  readonly coded?: Map<Coding, Uint8Array | null>;
}

function contentType(name: string): string {
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  switch (ext) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".md":
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".png":
      return "image/png";
    case ".woff2":
      return "font/woff2";
    case ".json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

function matches(header: string, etag: string): boolean {
  return header.split(",").some((part) => {
    const t = part.trim();
    return t === "*" || t === etag || t === `W/${etag}`;
  });
}

/** The module's static files and the application's, served under one prefix. */
export class Assets {
  readonly prefix: string;
  readonly #files: ReadonlyMap<string, File>;
  readonly #icons: ReadonlySet<string>;

  private constructor(prefix: string, files: ReadonlyMap<string, File>, icons: ReadonlySet<string>) {
    this.prefix = prefix;
    this.#files = files;
    this.#icons = icons;
  }

  /** Reads the module's files and the application's; a bad prefix, a missing file or a clashing name is an error. */
  static load(opts: AssetsOptions = {}): Result<Assets, string> {
    const prefix = opts.prefix ?? DEFAULT_ASSET_PREFIX;
    if (prefix.length < 2 || !prefix.startsWith("/") || !prefix.endsWith("/") || /[?#\\ ]/.test(prefix)) {
      return err(`assets: prefix ${JSON.stringify(prefix)} must start and end with / (for example /fw-ui/)`);
    }
    const files = new Map<string, File>();
    const add = (name: string, body: Uint8Array): void => {
      const h = sha256(body);
      const ct = contentType(name);
      files.set(name, {
        body,
        contentType: ct,
        etag: `"${h.slice(0, 32)}"`,
        version: h.slice(0, 12),
        ...(opts.compression === true && compressible(ct) ? { coded: new Map<Coding, Uint8Array | null>() } : {}),
      });
    };
    for (const name of MODULE_FILES) {
      let body: Uint8Array;
      try {
        // a plain Uint8Array: a Buffer's slice() shares its memory, and content() hands out copies
        body = new Uint8Array(readFileSync(new URL(`../src/assets/${name}`, import.meta.url)));
      } catch (e) {
        return err(`assets: file missing from the module: ${name} (${(e as Error).message})`);
      }
      add(name, body);
    }
    for (const f of opts.files ?? []) {
      if (f.name === "" || /[/\\]/.test(f.name) || f.name === "." || f.name === "..") {
        return err(`assets: added file name ${JSON.stringify(f.name)} must be a plain file name`);
      }
      if (files.has(f.name)) return err(`assets: added file ${f.name} has the name of a file that is already served`);
      add(f.name, typeof f.body === "string" ? new TextEncoder().encode(f.body) : new Uint8Array(f.body));
    }
    const sprite = new TextDecoder().decode(files.get(SPRITE_NAME)?.body);
    const icons = new Set([...sprite.matchAll(/<symbol id="i-([a-z0-9-]+)"/g)].map((m) => m[1] as string));
    if (icons.size === 0) return err("assets: the icon sprite has no symbols");
    return ok(new Assets(prefix, files, icons));
  }

  /** The names served, sorted. */
  names(): string[] {
    return [...this.#files.keys()].sort();
  }

  /** A file's bytes, or `undefined`. */
  content(name: string): Uint8Array | undefined {
    const f = this.#files.get(name);
    return f === undefined ? undefined : f.body.slice();
  }

  /** Whether a file is served. */
  has(name: string): boolean {
    return this.#files.has(name);
  }

  /** `<prefix><name>?v=<first 12 hex of the sha256>`; an unknown name throws. */
  url(name: string): string {
    const f = this.#files.get(name);
    if (f === undefined) throw new Error(`assets: unknown asset ${name}`);
    return `${this.prefix}${name}?v=${f.version}`;
  }

  /** The sprite's URL for `<use href>`, without `?v` (the fragment follows). */
  spriteUrl(): string {
    return `${this.prefix}${SPRITE_NAME}`;
  }

  /** Whether the sprite has the icon. */
  hasIcon(name: string): boolean {
    return this.#icons.has(name);
  }

  #encoded(f: File, coding: Coding): Uint8Array | undefined {
    if (f.coded === undefined) return undefined;
    let b = f.coded.get(coding);
    if (b === undefined) {
      const c = encode(coding, f.body);
      b = c.byteLength < f.body.byteLength ? c : null;
      f.coded.set(coding, b);
    }
    return b ?? undefined;
  }

  #nameOf(pathname: string): string | undefined {
    if (pathname === SPRITE_ALIAS_PATH) return SPRITE_NAME;
    if (!pathname.startsWith(this.prefix)) return undefined;
    const name = pathname.slice(this.prefix.length);
    return name === "" || name.includes("/") ? undefined : name;
  }

  /** The answer to a request for a file; `undefined` when the path is not one of the files' (the router goes on). */
  serve(req: Request): Response | undefined {
    const url = new URL(req.url);
    const name = this.#nameOf(url.pathname);
    if (name === undefined) return undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" } });
    }
    const f = this.#files.get(name);
    if (f === undefined) return new Response("404 page not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    const h = new Headers();
    let body = f.body;
    let etag = f.etag;
    let coding: Coding | "" = "";
    if (f.coded !== undefined) {
      addVary(h);
      const c = negotiate(req.headers.get("Accept-Encoding") ?? "");
      if (c !== "") {
        const b = this.#encoded(f, c);
        if (b !== undefined) [body, etag, coding] = [b, variantTag(f.etag, c), c];
      }
    }
    h.set("Cache-Control", url.searchParams.has("v") ? "public, max-age=31536000, immutable" : "public, max-age=3600, must-revalidate");
    const inm = req.headers.get("If-None-Match");
    if (inm !== null) {
      const tag = matches(inm, etag) ? etag : etag !== f.etag && matches(inm, f.etag) ? f.etag : undefined;
      if (tag !== undefined) {
        h.set("ETag", tag);
        return new Response(null, { status: 304, headers: h });
      }
    }
    h.set("ETag", etag);
    h.set("Content-Type", f.contentType);
    if (coding !== "") h.set("Content-Encoding", coding);
    h.set("Content-Length", String(body.byteLength));
    return new Response(req.method === "HEAD" ? null : body.slice(), { status: 200, headers: h });
  }

  /** The routes that serve the files, for `compileApp`: `GET {prefix}{name}` and the sprite's alias (the router answers HEAD from GET). */
  routes(): readonly Route[] {
    const handler = (req: Request): Response =>
      this.serve(req) ?? new Response("404 page not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return [
      route({ method: "GET", path: `${this.prefix}{name}`, module: "ui", auth: "public", handler }),
      route({ method: "GET", path: SPRITE_ALIAS_PATH, module: "ui", auth: "public", handler }),
    ];
  }
}
