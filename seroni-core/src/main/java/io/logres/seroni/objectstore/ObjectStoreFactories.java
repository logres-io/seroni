package io.logres.seroni.objectstore;

import io.logres.seroni.core.Boot;
import java.io.IOException;
import java.time.InstantSource;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * The object store drivers of {@code seroni-core}, chosen in code. Each is a record: its
 * values are checked when it is built, and {@code with...} methods return copies. The S3 driver is
 * {@code S3ObjectStores.s3} in {@code seroni-objectstore-s3}.
 *
 * <pre>{@code
 * ObjectStores.builder(boot).store("test", ObjectStoreFactories.memory()).build()
 * }</pre>
 */
public final class ObjectStoreFactories {

  /** The largest value a store accepts unless told otherwise: 64 MiB. */
  public static final int DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

  private ObjectStoreFactories() {}

  /**
   * The {@code memory} driver: values live in this JVM only.
   *
   * @return the store, with a 64 MiB limit
   */
  public static MemoryStore memory() {
    return new MemoryStore(DEFAULT_MAX_BYTES, 0);
  }

  /**
   * The {@code folder} driver: a value is a file under the directory. Allowed only when {@code
   * APP_ENV} is {@code local} or {@code test}; elsewhere start-up fails, because a folder on one
   * machine is not shared storage.
   *
   * @param directory an absolute path; created if missing
   * @return the store, with a 64 MiB limit and a 5 GiB stream limit
   * @throws IllegalArgumentException for a relative path
   */
  public static FolderStore folder(Path directory) {
    return new FolderStore(directory, DEFAULT_MAX_BYTES, ObjectStoreCapabilities.DEFAULT_MAX_STREAM_BYTES);
  }

  static void checkSize(int length, int maxBytes) {
    if (length > maxBytes) {
      throw new IllegalArgumentException("content is " + length + " bytes, over the store's limit of " + maxBytes);
    }
  }

  static int checkLimit(int maxBytes) {
    if (maxBytes < 1) {
      throw new IllegalArgumentException("maxBytes must be at least 1, was " + maxBytes);
    }
    return maxBytes;
  }

  static long checkStreamLimit(long maxStreamBytes) {
    if (maxStreamBytes < 1) {
      throw new IllegalArgumentException("maxStreamBytes must be at least 1, was " + maxStreamBytes);
    }
    return maxStreamBytes;
  }

  /**
   * The {@code memory} driver.
   *
   * @param maxBytes the largest whole value accepted
   * @param maxStreamBytes the largest value a streamed write, a write URL or a multipart upload may
   *     store; {@code 0} means {@code maxBytes} (the memory driver holds every value in memory)
   */
  public record MemoryStore(int maxBytes, long maxStreamBytes) {

    /** Checks the limits. */
    public MemoryStore {
      checkLimit(maxBytes);
      if (maxStreamBytes != 0) {
        checkStreamLimit(maxStreamBytes);
      }
    }

    /**
     * The driver with a size limit and the stream limit equal to it.
     *
     * @param maxBytes the largest value accepted
     */
    public MemoryStore(int maxBytes) {
      this(maxBytes, 0);
    }

    /**
     * A copy with another size limit.
     *
     * @param value at least 1
     * @return the copy
     */
    public MemoryStore withMaxBytes(int value) {
      return new MemoryStore(value, maxStreamBytes);
    }

    /**
     * A copy with another stream limit (contract section 11).
     *
     * @param value at least 1
     * @return the copy
     */
    public MemoryStore withMaxStreamBytes(long value) {
      return new MemoryStore(maxBytes, checkStreamLimit(value));
    }

    /** Linear-boot factory method. */
    public ObjectStore create(String name, Boot boot) {
      long stream = maxStreamBytes == 0 ? maxBytes : maxStreamBytes;
      return new MemoryObjectStore(name, maxBytes, stream, boot.clock());
    }
  }

  /**
   * The {@code folder} driver.
   *
   * @param directory the absolute folder holding the values
   * @param maxBytes the largest whole value accepted
   * @param maxStreamBytes the largest value a streamed write, a write URL or a multipart upload may
   *     store
   */
  public record FolderStore(Path directory, int maxBytes, long maxStreamBytes) {

    /** Checks the path and the limits. */
    public FolderStore {
      if (!directory.isAbsolute()) {
        throw new IllegalArgumentException("directory must be an absolute path, was " + directory);
      }
      checkLimit(maxBytes);
      checkStreamLimit(maxStreamBytes);
    }

    /**
     * The driver with a size limit and the default stream limit, 5 GiB.
     *
     * @param directory the absolute folder holding the values
     * @param maxBytes the largest value accepted
     */
    public FolderStore(Path directory, int maxBytes) {
      this(directory, maxBytes, ObjectStoreCapabilities.DEFAULT_MAX_STREAM_BYTES);
    }

    /**
     * A copy with another size limit.
     *
     * @param value at least 1
     * @return the copy
     */
    public FolderStore withMaxBytes(int value) {
      return new FolderStore(directory, value, maxStreamBytes);
    }

    /**
     * A copy with another stream limit (contract section 11).
     *
     * @param value at least 1
     * @return the copy
     */
    public FolderStore withMaxStreamBytes(long value) {
      return new FolderStore(directory, maxBytes, value);
    }

    /** Linear-boot factory method. */
    public ObjectStore create(String name, Boot boot) {
      return createWith(name, boot.config().environment(), boot.clock());
    }

    private ObjectStore createWith(String name, String environment, InstantSource clock) {
      if (!environment.equals("local") && !environment.equals("test")) {
        throw new IllegalStateException(
            "the folder object store is allowed only when APP_ENV is local or test (it is '"
                + environment
                + "'): a folder on one machine is not shared storage; use S3 ObjectStores.s3 when deployed");
      }
      try {
        Files.createDirectories(directory);
        return new FolderObjectStore(name, directory.toRealPath(), maxBytes, maxStreamBytes, clock);
      } catch (IOException e) {
        throw new IllegalArgumentException("directory " + directory + " cannot be created or resolved", e);
      }
    }
  }
}
