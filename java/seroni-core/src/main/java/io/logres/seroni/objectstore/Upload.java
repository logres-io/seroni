package io.logres.seroni.objectstore;

/**
 * A multipart upload in progress ({@link ObjectStoreCapabilities#startUpload}). It is plain data:
 * an application keeps it between requests, or hands the id to its client and takes it back.
 * Holding an id gives a client nothing by itself: only a signed part URL reaches the store.
 *
 * @param key the key the value will have
 * @param id the upload's id, opaque text the driver made (at most 1,024 printable ASCII characters
 *     without spaces)
 */
public record Upload(String key, String id) {}
