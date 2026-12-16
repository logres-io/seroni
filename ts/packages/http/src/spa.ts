import { readdir, readFile, lstat } from "node:fs/promises";
import path from "node:path";
import {
  err,
  nodeCrypto,
  ok,
  serviceError,
  startupError,
  type CryptoPort,
  type Result,
  type StartupError,
} from "@seroni/core";
import { applySecurityHeaders, DEFAULT_SPA_CSP } from "./middleware.ts";
import { problem, type HttpMethod } from "./types.ts";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
};

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

function fileExtension(name: string): string {
  const slash = name.lastIndexOf("/");
  const dot = name.lastIndexOf(".");
  return dot <= slash ? "" : name.slice(dot).toLowerCase();
}

export function isSpaAssetExtension(segment: string): boolean {
  return Object.prototype.hasOwnProperty.call(CONTENT_TYPES, fileExtension(segment));
}

export function spaContentType(name: string): string {
  return CONTENT_TYPES[fileExtension(name)] ?? "application/octet-stream";
}

export interface SpaFile {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
}

export interface SpaOptions {
  readonly prefix?: string;
  readonly apiPrefixes?: readonly string[];
  readonly assetsDirectory?: string;
  readonly csp?: string;
}

export interface SpaBundle {
  readonly prefix: readonly string[];
  readonly prefixText: string;
  readonly apiPrefixes: ReadonlySet<string>;
  readonly assetsDirectory: string;
  readonly csp: string;
  readonly files: ReadonlyMap<string, SpaFile>;
  readonly index: SpaFile | undefined;
}

function normalizePrefix(prefix = "/"): { segments: readonly string[]; text: string } {
  if (prefix === "/" || prefix === "") return { segments: [], text: "/" };
  const clean = prefix.replace(/^\/+/, "").replace(/\/+$/, "");
  return { segments: clean.length === 0 ? [] : clean.split("/"), text: `/${clean}` };
}

function isHiddenPath(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg.startsWith("."));
}

export function createSpaFromMemory(
  rawFiles: Readonly<Record<string, string | Uint8Array>>,
  opts: SpaOptions = {},
  cryptoPort: CryptoPort = nodeCrypto(),
): SpaBundle {
  const encoder = new TextEncoder();
  const files = new Map<string, SpaFile>();
  for (const [rawPath, content] of Object.entries(rawFiles)) {
    const rel = rawPath.replace(/^\/+/, "");
    if (isHiddenPath(rel) || rel === "csp-hashes.json") continue;
    const bytes = typeof content === "string" ? encoder.encode(content) : content;
    const sha = cryptoPort.sha256Hex(bytes);
    files.set(rel, {
      bytes,
      contentType: spaContentType(rel),
      etag: `"${sha.slice(0, 32)}"`,
    });
  }
  const { segments, text } = normalizePrefix(opts.prefix);
  const apiPrefixes = new Set<string>(["api", "auth", "health", ...(opts.apiPrefixes ?? [])]);
  return {
    prefix: segments,
    prefixText: text,
    apiPrefixes,
    assetsDirectory: opts.assetsDirectory ?? "assets",
    csp: opts.csp ?? DEFAULT_SPA_CSP,
    files,
    index: files.get("index.html"),
  };
}

export async function createSpaFromDirectory(
  dir: string,
  opts: SpaOptions = {},
  cryptoPort: CryptoPort = nodeCrypto(),
): Promise<Result<SpaBundle, StartupError>> {
  const rawFiles: Record<string, Uint8Array> = {};
  const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(currentDir);
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const full = path.join(currentDir, entry);
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      if (st.isDirectory()) {
        await walk(full, rel);
      } else if (st.isFile()) {
        rawFiles[rel] = new Uint8Array(await readFile(full));
      }
    }
  };
  try {
    await walk(dir, "");
  } catch (e: unknown) {
    return err(
      startupError([
        `spa: cannot load directory '${dir}': ${e instanceof Error ? e.message : String(e)}`,
      ]),
    );
  }
  return ok(createSpaFromMemory(rawFiles, opts, cryptoPort));
}

function isCleanSegments(segments: readonly string[]): boolean {
  for (const s of segments) {
    if (s.length === 0 || s.startsWith(".")) return false;
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      if (code === 92 || code === 47 || code < 0x20 || code === 0x7f) {
        return false;
      }
    }
  }
  return true;
}

function etagMatches(ifNoneMatchHeader: string | null, etag: string): boolean {
  if (!ifNoneMatchHeader) return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (trimmed === "*") return true;
  const target = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const rawPart of trimmed.split(",")) {
    const token = rawPart.trim();
    if (token === "*") return true;
    const normalized = token.startsWith("W/") ? token.slice(2) : token;
    if (normalized === target) return true;
  }
  return false;
}

export class SpaHandler {
  readonly #bundle: SpaBundle;
  readonly #apiPrefixes: ReadonlySet<string>;

  constructor(bundle: SpaBundle, extraRouteFirstSegments: readonly string[] = []) {
    this.#bundle = bundle;
    const merged = new Set<string>(bundle.apiPrefixes);
    for (const seg of extraRouteFirstSegments) {
      if (seg.length > 0) merged.add(seg);
    }
    this.#apiPrefixes = merged;
  }

  #secure(res: Response): Response {
    const out = new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    applySecurityHeaders(out.headers, { contentSecurityPolicy: this.#bundle.csp });
    return out;
  }

  #notFound(): Response {
    const res = problem(serviceError(404, "NOT_FOUND", "no route for this path"), {
      "Cache-Control": "no-store",
    });
    return this.#secure(res);
  }

  #serveFile(request: Request, method: HttpMethod, file: SpaFile, cacheControl: string): Response {
    const matched = etagMatches(request.headers.get("If-None-Match"), file.etag);
    if (matched) {
      const h = new Headers({
        "Cache-Control": cacheControl,
        ETag: file.etag,
      });
      return this.#secure(new Response(null, { status: 304, headers: h }));
    }
    const h = new Headers({
      "Content-Type": file.contentType,
      "Cache-Control": cacheControl,
      ETag: file.etag,
      "Content-Length": String(file.bytes.byteLength),
    });
    const body = method === "HEAD" ? null : new Uint8Array(file.bytes);
    return this.#secure(new Response(body, { status: 200, headers: h }));
  }

  /**
   * Answers a request that matched no application route.
   * Returns `undefined` when outside the SPA prefix (caller returns normal router 404).
   */
  answer(request: Request, method: HttpMethod, segments: readonly string[]): Response | undefined {
    const prefix = this.#bundle.prefix;
    if (segments.length < prefix.length) return undefined;
    for (let i = 0; i < prefix.length; i++) {
      if (segments[i] !== prefix[i]) return undefined;
    }

    const rest = segments.slice(prefix.length);
    const isRoot = rest.length === 0 || (rest.length === 1 && rest[0] === "");

    // 1. API prefix: 404 JSON, never index.html, for any method
    if (!isRoot && this.#apiPrefixes.has(rest[0]!)) {
      return this.#notFound();
    }

    // 2. Only GET and HEAD
    if (method !== "GET" && method !== "HEAD") {
      const res = problem(
        serviceError(405, "METHOD_NOT_ALLOWED", "method not allowed for this path"),
        {
          Allow: "GET, HEAD",
          "Cache-Control": "no-store",
        },
      );
      return this.#secure(res);
    }

    // 3. Unclean paths never reach index.html
    if (!isRoot && !isCleanSegments(rest)) {
      return this.#notFound();
    }

    const index = this.#bundle.index;
    if (!index) {
      return this.#notFound();
    }

    // 4. Root or /index.html
    if (isRoot || (rest.length === 1 && rest[0] === "index.html")) {
      return this.#serveFile(request, method, index, "no-cache");
    }

    // 5. Indexed static file
    const relPath = rest.join("/");
    const file = this.#bundle.files.get(relPath);
    if (file) {
      const hashed = rest.length > 1 && rest[0] === this.#bundle.assetsDirectory;
      return this.#serveFile(request, method, file, hashed ? IMMUTABLE_CACHE : "no-cache");
    }

    // 6. Missing asset under assets/ or known asset extension -> 404
    const lastSeg = rest[rest.length - 1] ?? "";
    if (rest[0] === this.#bundle.assetsDirectory || isSpaAssetExtension(lastSeg)) {
      return this.#notFound();
    }

    // 7. Client-side SPA route fallback -> index.html
    return this.#serveFile(request, method, index, "no-cache");
  }
}
