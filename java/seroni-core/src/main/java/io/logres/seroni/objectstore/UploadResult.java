package io.logres.seroni.objectstore;

/**
 * The outcome of an operation on a multipart upload that may no longer exist (object-stores contract
 * section 16, rule 5): it was done, or the upload was never started, was aborted (by the
 * application or the clean-up loop) or was completed.
 *
 * @param <T> what the operation answers when it was done
 */
public sealed interface UploadResult<T> {

  /**
   * The operation was done.
   *
   * @param <T> the answer's type
   * @param value the answer
   */
  record Done<T>(T value) implements UploadResult<T> {}

  /**
   * There is no unfinished upload with that id for that key.
   *
   * @param <T> the answer's type the operation would have had
   * @param store the store's name
   * @param key the upload's key
   */
  record NotFound<T>(String store, String key) implements UploadResult<T> {}

  /**
   * The answer, for a caller that has no use for the other outcome (a test).
   *
   * @return the answer of {@link Done}
   * @throws IllegalStateException for {@link NotFound}
   */
  default T orElseThrow() {
    return switch (this) {
      case Done<T> d -> d.value();
      case NotFound<T> n ->
          throw new IllegalStateException(
              "object store '" + n.store() + "' has no unfinished upload with that id for '" + n.key() + "'");
    };
  }
}
