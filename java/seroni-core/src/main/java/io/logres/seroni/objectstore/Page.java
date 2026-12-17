package io.logres.seroni.objectstore;

import java.util.List;

/**
 * One page of a listing ({@link ObjectStoreCapabilities#list}).
 *
 * @param entries the values, in ascending order of the key's bytes
 * @param next the {@link ListOptions#after()} of the next page, {@code ""} when the listing is
 *     complete
 */
public record Page(List<Entry> entries, String next) {

  /** Copies the entries. */
  public Page {
    entries = List.copyOf(entries);
  }

  /**
   * Whether the listing ends with this page.
   *
   * @return true when {@link #next()} is empty
   */
  public boolean complete() {
    return next.isEmpty();
  }

  /**
   * One value of a listing.
   *
   * @param key the value's key
   * @param size its size in bytes
   */
  public record Entry(String key, long size) {}
}
