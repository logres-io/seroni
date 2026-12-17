import type { Instant } from "@seroni/core";

export type ObjectStoreError =
  | {
      readonly kind: "invalid-argument";
      readonly message: string;
    }
  | {
      readonly kind: "unsupported";
      readonly store: string;
      readonly message: string;
    }
  | {
      readonly kind: "upload-not-found";
      readonly store: string;
      readonly key: string;
      readonly message: string;
    }
  | {
      readonly kind: "store-failure";
      readonly store: string;
      readonly key?: string;
      readonly message: string;
      readonly cause?: unknown;
    };

export type SignedUrlError =
  | {
      readonly kind: "invalid";
      readonly reason: string;
    }
  | {
      readonly kind: "expired";
      readonly expiredAt: Instant;
      readonly message: string;
    };

export function invalidArgumentError(message: string): ObjectStoreError {
  return { kind: "invalid-argument", message };
}

export function unsupportedError(store: string, what: string): ObjectStoreError {
  return {
    kind: "unsupported",
    store,
    message: `object store '${store}' cannot ${what}`,
  };
}

export function uploadNotFoundError(store: string, key: string): ObjectStoreError {
  return {
    kind: "upload-not-found",
    store,
    key,
    message: `object store '${store}' has no unfinished upload with that id for '${printableKey(key)}'`,
  };
}

export function storeFailureError(
  store: string,
  message: string,
  extra?: { readonly key?: string; readonly cause?: unknown },
): ObjectStoreError {
  return {
    kind: "store-failure",
    store,
    message,
    ...(extra?.key !== undefined ? { key: extra.key } : {}),
    ...(extra?.cause !== undefined ? { cause: extra.cause } : {}),
  };
}

export function isStoreFailure(error: ObjectStoreError): boolean {
  return error.kind === "store-failure";
}

/**
 * Shortens a key for an error message and replaces non-printable ASCII bytes with '?'.
 */
export function printableKey(key: string): string {
  const max = Math.min(key.length, 80);
  let out = "";
  for (let i = 0; i < max; i++) {
    const c = key.charCodeAt(i);
    out += c < 32 || c >= 127 ? "?" : key[i]!;
  }
  return out;
}
