import { err, ok } from "@seroni/core";
import type { ObjectStore, ObjectStores } from "@seroni/objectstore";
import type { ArchiveObjectStore, ArchiveObjectStoreLookup } from "./archive-store.ts";

/** An `@seroni/objectstore` store as the place archived partitions go. */
export function objectStoreArchive(store: ObjectStore): ArchiveObjectStore {
  return {
    async putObject(key, object) {
      const res = await store.putObject(key, object.content, object.contentType);
      return res.ok ? ok(undefined) : err(res.error.message);
    },
    async getObject(key) {
      const res = await store.getObject(key);
      if (!res.ok) return err(res.error.message);
      return ok(
        res.value === undefined ? null : { content: res.value.content, contentType: res.value.contentType },
      );
    },
    async deleteObject(key) {
      const res = await store.delete(key);
      return res.ok ? ok(undefined) : err(res.error.message);
    },
  };
}

/** The application's named object stores, looked up by the name `archiveThenDropAfter` was given. */
export function objectStoresArchive(stores: ObjectStores): ArchiveObjectStoreLookup {
  return {
    get(name) {
      const store = stores.get(name);
      return store === undefined ? undefined : objectStoreArchive(store);
    },
  };
}
