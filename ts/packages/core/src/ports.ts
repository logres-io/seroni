import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, stat, readdir } from "node:fs/promises";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";

export interface CryptoPort {
  sha256Hex(input: string | Uint8Array): string;
  sha256Bytes(input: string | Uint8Array): Uint8Array;
  hmacSha256Hex(secret: string | Uint8Array, data: string | Uint8Array): string;
  timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  randomBytes(length: number): Uint8Array;
  randomHex(bytes: number): string;
}

export function nodeCrypto(): CryptoPort {
  return {
    sha256Hex(input: string | Uint8Array): string {
      return createHash("sha256").update(input).digest("hex");
    },
    sha256Bytes(input: string | Uint8Array): Uint8Array {
      return new Uint8Array(createHash("sha256").update(input).digest());
    },
    hmacSha256Hex(secret: string | Uint8Array, data: string | Uint8Array): string {
      return createHmac("sha256", secret).update(data).digest("hex");
    },
    timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
      if (a.byteLength !== b.byteLength) return false;
      return timingSafeEqual(a, b);
    },
    randomBytes(length: number): Uint8Array {
      return new Uint8Array(randomBytes(length));
    },
    randomHex(bytes: number): string {
      return randomBytes(bytes).toString("hex");
    },
  };
}

export interface FileSystemPort {
  readText(path: string): Promise<Result<string, "not-found" | string>>;
  readBytes(path: string): Promise<Result<Uint8Array, "not-found" | string>>;
  exists(path: string): Promise<boolean>;
  listFiles(dir: string): Promise<Result<readonly string[], "not-found" | string>>;
}

export function nodeFileSystem(): FileSystemPort {
  return {
    async readText(path: string): Promise<Result<string, "not-found" | string>> {
      try {
        const text = await readFile(path, "utf8");
        return ok(text);
      } catch (e: unknown) {
        if ((e as { code?: string })?.code === "ENOENT") {
          return err("not-found");
        }
        return err(e instanceof Error ? e.message : String(e));
      }
    },
    async readBytes(path: string): Promise<Result<Uint8Array, "not-found" | string>> {
      try {
        const buf = await readFile(path);
        return ok(new Uint8Array(buf));
      } catch (e: unknown) {
        if ((e as { code?: string })?.code === "ENOENT") {
          return err("not-found");
        }
        return err(e instanceof Error ? e.message : String(e));
      }
    },
    async exists(path: string): Promise<boolean> {
      try {
        await stat(path);
        return true;
      } catch {
        return false;
      }
    },
    async listFiles(dir: string): Promise<Result<readonly string[], "not-found" | string>> {
      try {
        const entries = await readdir(dir);
        return ok(entries);
      } catch (e: unknown) {
        if ((e as { code?: string })?.code === "ENOENT") {
          return err("not-found");
        }
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

export function memoryFileSystem(files: Readonly<Record<string, string | Uint8Array>>): FileSystemPort {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const normalized = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(files)) {
    const clean = k.replace(/^\.\//, "");
    normalized.set(clean, typeof v === "string" ? encoder.encode(v) : v);
  }
  return {
    async readText(path: string): Promise<Result<string, "not-found" | string>> {
      const clean = path.replace(/^\.\//, "");
      const bytes = normalized.get(clean);
      if (bytes === undefined) return err("not-found");
      try {
        return ok(decoder.decode(bytes));
      } catch (e: unknown) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
    async readBytes(path: string): Promise<Result<Uint8Array, "not-found" | string>> {
      const clean = path.replace(/^\.\//, "");
      const bytes = normalized.get(clean);
      if (bytes === undefined) return err("not-found");
      return ok(bytes);
    },
    async exists(path: string): Promise<boolean> {
      return normalized.has(path.replace(/^\.\//, ""));
    },
    async listFiles(dir: string): Promise<Result<readonly string[], "not-found" | string>> {
      const clean = dir.replace(/^\.\//, "").replace(/\/$/, "");
      const prefix = clean === "" || clean === "." ? "" : `${clean}/`;
      const names = new Set<string>();
      for (const k of normalized.keys()) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length);
          const first = rest.split("/")[0];
          if (first) names.add(first);
        }
      }
      return ok([...names].sort());
    },
  };
}

export interface EnvironmentPort {
  get(name: string): string | undefined;
}

export function processEnvironment(): EnvironmentPort {
  return {
    get(name: string): string | undefined {
      return process.env[name];
    },
  };
}

export function memoryEnvironment(vars: Readonly<Record<string, string | undefined>>): EnvironmentPort {
  return {
    get(name: string): string | undefined {
      return vars[name];
    },
  };
}

export type SignalName = "SIGTERM" | "SIGINT";

export interface SignalsPort {
  onShutdownSignal(handler: (signal: SignalName) => void): () => void;
}

export function processSignals(): SignalsPort {
  return {
    onShutdownSignal(handler: (signal: SignalName) => void): () => void {
      const onTerm = (): void => handler("SIGTERM");
      const onInt = (): void => handler("SIGINT");
      process.on("SIGTERM", onTerm);
      process.on("SIGINT", onInt);
      return () => {
        process.off("SIGTERM", onTerm);
        process.off("SIGINT", onInt);
      };
    },
  };
}
