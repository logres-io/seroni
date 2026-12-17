/**
 * Object stores: put, get and delete bytes by key, in stores named in code and backed by a driver
 * (memory and folder here, S3 in {@code seroni-objectstore-s3}).
 *
 * <p>Beside the whole-value operations of {@link io.logres.seroni.objectstore.ObjectStore},
 * the capabilities of contract sections 10 to 17 are functions of {@link
 * io.logres.seroni.objectstore.ObjectStoreCapabilities} over optional driver interfaces
 * ({@link io.logres.seroni.objectstore.Presigner}, {@link
 * io.logres.seroni.objectstore.Streamer}, {@link
 * io.logres.seroni.objectstore.Lister}, {@link
 * io.logres.seroni.objectstore.Multiparter}): signed URLs, streaming, listing and multipart
 * uploads. A driver without one answers {@link
 * io.logres.seroni.objectstore.ObjectStoreUnsupportedException}.
 */
@org.jspecify.annotations.NullMarked
package io.logres.seroni.objectstore;
