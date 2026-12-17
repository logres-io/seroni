package io.logres.seroni.objectstore;

/**
 * A stored part of a multipart upload: what {@link ObjectStoreCapabilities#completeUpload} is given
 * for each.
 *
 * @param number the part's number, 1 to {@link ObjectStoreCapabilities#MAX_PARTS}
 * @param etag the part's tag: the {@code ETag} header of the answer to the part's {@code PUT}, or
 *     what {@link ObjectStoreCapabilities#writePart} returned; with or without its double quotes
 */
public record Part(int number, String etag) {}
