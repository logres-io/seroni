import { ok, type Result } from "@seroni/core";

export const ARCHIVE_CONTENT_TYPE = "application/gzip";

export interface ArchiveObject {
  readonly content: Uint8Array;
  readonly contentType: string;
}

/**
 * Minimal object store port required by `archiveThenDropAfter`.
 */
export interface ArchiveObjectStore {
  putObject(key: string, object: ArchiveObject): Promise<Result<void, string>>;
  getObject(key: string): Promise<Result<ArchiveObject | null, string>>;
  deleteObject(key: string): Promise<Result<void, string>>;
}

export interface ArchiveObjectStoreLookup {
  get(name: string): ArchiveObjectStore | undefined;
}

/**
 * Simple in-memory archive store useful for tests and local development.
 */
export class MemoryArchiveStore implements ArchiveObjectStore {
  readonly #objects = new Map<string, ArchiveObject>();

  async putObject(key: string, object: ArchiveObject): Promise<Result<void, string>> {
    this.#objects.set(key, {
      content: new Uint8Array(object.content),
      contentType: object.contentType,
    });
    return ok(undefined);
  }

  async getObject(key: string): Promise<Result<ArchiveObject | null, string>> {
    const found = this.#objects.get(key);
    if (!found) {
      return ok(null);
    }
    return ok({
      content: new Uint8Array(found.content),
      contentType: found.contentType,
    });
  }

  async deleteObject(key: string): Promise<Result<void, string>> {
    this.#objects.delete(key);
    return ok(undefined);
  }

  keys(): readonly string[] {
    return [...this.#objects.keys()].sort();
  }

  getRaw(key: string): ArchiveObject | undefined {
    return this.#objects.get(key);
  }
}
