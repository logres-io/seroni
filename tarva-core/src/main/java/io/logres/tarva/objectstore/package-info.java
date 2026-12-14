/**
 * Object stores: put, get and delete bytes by key, in stores named in code and backed by a driver
 * (memory and folder here, S3 in {@code tarva-objectstore-s3}).
 *
 * <p>Beside the whole-value operations of {@link io.logres.tarva.objectstore.ObjectStore},
 * the capabilities of contract sections 10 to 17 are functions of {@link
 * io.logres.tarva.objectstore.ObjectStoreCapabilities} over optional driver interfaces
 * ({@link io.logres.tarva.objectstore.Presigner}, {@link
 * io.logres.tarva.objectstore.Streamer}, {@link
 * io.logres.tarva.objectstore.Lister}, {@link
 * io.logres.tarva.objectstore.Multiparter}): signed URLs, streaming, listing and multipart
 * uploads. A driver without one answers {@link
 * io.logres.tarva.objectstore.ObjectStoreUnsupportedException}.
 */
@org.jspecify.annotations.NullMarked
package io.logres.tarva.objectstore;
