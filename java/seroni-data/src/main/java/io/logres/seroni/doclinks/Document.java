package io.logres.seroni.doclinks;

import org.jspecify.annotations.Nullable;

/**
 * What a link gives: one value of one object store (contract section 4.2).
 *
 * @param store the object store's name
 * @param key the value's key, under the client's prefix. A link serves whatever value is at the key
 *     when it is opened: write each document to a key of its own and never overwrite it
 * @param downloadAs when set, the answer is a download with this file name. It is stored in plain
 *     text: never a person's name. Null or empty: the browser decides (a PDF is usually shown)
 */
public record Document(String store, String key, @Nullable String downloadAs) {

  /**
   * A document without a download name.
   *
   * @param store the object store's name
   * @param key the key
   * @return the document
   */
  public static Document of(String store, String key) {
    return new Document(store, key, null);
  }

  /**
   * This document, answered as a download with this file name.
   *
   * @param name the file name; never a person's name
   * @return a copy with the name
   */
  public Document downloadAs(String name) {
    return new Document(store, key, name);
  }
}
