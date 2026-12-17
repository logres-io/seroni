package io.logres.seroni.objectstore;

/**
 * The driver contract of listing (object-stores contract section 15), an optional part of a driver
 * beside {@link ObjectStore}. Applications call {@link ObjectStoreCapabilities#list}.
 */
public interface Lister {

  /**
   * The keys that start with {@code options.prefix()} and are greater than {@code options.after()},
   * ascending, at most {@code options.limit()}.
   *
   * @param options the checked options; the limit is never zero
   * @return the page
   * @throws ObjectStoreException when the store cannot be listed
   */
  Page listPage(ListOptions options);
}
