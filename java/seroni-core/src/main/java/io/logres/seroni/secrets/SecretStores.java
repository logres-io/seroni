package io.logres.seroni.secrets;

import io.logres.seroni.core.Boot;
import io.logres.seroni.core.MonotonicClock;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * The secret store drivers, chosen in code (secrets contract section 4; config-and-code contract
 * section 3.7). Each is a record: its values are checked when it is built, and {@code with...}
 * methods return copies.
 *
 * <pre>{@code
 * SecretResolver.builder(boot)
 *     .store("files", SecretStores.file(Path.of("/run/secrets/clients")).withCache(CachePolicy.of(Duration.ofMinutes(1), 1000)))
 *     .store("env", SecretStores.env("CLIENT_SECRET_"))
 *     .defaultStore("files")
 *     .build()
 * }</pre>
 */
public final class SecretStores {

  static final String BLOCKED =
      "SecretStores.platform() cannot build the platform driver (seroni-core does not depend on"
          + " seroni-logres): use PlatformSecrets.store() from seroni-logres"
          + " (secrets contract, section 4)";

  private SecretStores() {}

  /**
   * The {@code env} driver: {@code prefix + E(client) + "__" + E(name)}.
   *
   * @param prefix {@code [A-Z][A-Z0-9_]*_}, at least 4 characters, not a framework component's
   * @return the store, with {@link CachePolicy#defaults()}
   * @throws IllegalArgumentException for a prefix that is not allowed
   */
  public static EnvStore env(String prefix) {
    return new EnvStore(prefix, CachePolicy.defaults());
  }

  /**
   * The {@code file} driver: {@code <directory>/<client>/<name>}.
   *
   * @param directory an absolute path; it must be a directory at start-up
   * @return the store, with a 64 KiB limit and {@link CachePolicy#defaults()}
   * @throws IllegalArgumentException for a relative path
   */
  public static FileStore file(Path directory) {
    return new FileStore(directory, 65_536, CachePolicy.defaults());
  }

  /**
   * The {@code memory} driver: a {@link MemorySecretStore} the caller holds, which can be written
   * to. It is for tests and local development: start-up fails unless {@code APP_ENV} is {@code
   * local} or {@code test}, because a secret written to it (a client's data key, for one) does not
   * survive the process.
   *
   * @param store the store, shared with the test that seeds and reads it
   * @return the factory, without a cache ({@link CachePolicy#none()}) unless {@code withCache}
   *     gives one
   */
  public static MemoryStore memory(MemorySecretStore store) {
    return new MemoryStore(store, CachePolicy.none());
  }

  /**
   * The {@code platform} driver's placeholder. The driver needs the platform client, which this
   * module cannot depend on, so start-up fails naming {@code PlatformSecrets.store()} in {@code
   * seroni-logres}, which is the driver (secrets contract section 4).
   *
   * @return the store
   */
  public static PlatformStore platform() {
    return new PlatformStore(CachePolicy.defaults());
  }

  /**
   * The {@code env} driver.
   *
   * @param prefix the variables' prefix
   * @param cache how found values are cached
   */
  public record EnvStore(String prefix, CachePolicy cache) {

    /** Checks the prefix. */
    public EnvStore {
      EnvSecretStore.checkPrefix(prefix);
    }

    /**
     * A copy with another cache policy.
     *
     * @param value the policy
     * @return the copy
     */
    public EnvStore withCache(CachePolicy value) {
      return new EnvStore(prefix, value);
    }

    /** Linear-boot factory method. */
    public SecretStore create(String name, Boot boot) {
      return cached(new EnvSecretStore(name, prefix, boot.environment()), cache, boot);
    }
  }

  /**
   * The {@code file} driver.
   *
   * @param directory the absolute directory holding one directory per client
   * @param maxBytes the largest file read, 1 B to 1 MiB
   * @param cache how found values are cached
   */
  public record FileStore(Path directory, int maxBytes, CachePolicy cache) {

    /** Checks the path and the limit. */
    public FileStore {
      if (!directory.isAbsolute()) {
        throw new IllegalArgumentException("directory must be an absolute path, was " + directory);
      }
      if (maxBytes < 1 || maxBytes > 1_048_576) {
        throw new IllegalArgumentException("maxBytes must be 1 to 1048576, was " + maxBytes);
      }
    }

    /**
     * A copy with another file size limit.
     *
     * @param value 1 B to 1 MiB
     * @return the copy
     */
    public FileStore withMaxBytes(int value) {
      return new FileStore(directory, value, cache);
    }

    /**
     * A copy with another cache policy.
     *
     * @param value the policy
     * @return the copy
     */
    public FileStore withCache(CachePolicy value) {
      return new FileStore(directory, maxBytes, value);
    }

    /** Linear-boot factory method. */
    public SecretStore create(String name, Boot boot) {
      return createWith(name, boot.monotonicClock());
    }

    private SecretStore createWith(String name, MonotonicClock clock) {
      if (!Files.isDirectory(directory)) {
        throw new IllegalArgumentException("directory " + directory + " is not a directory");
      }
      Path root;
      try {
        root = directory.toRealPath();
      } catch (IOException e) {
        throw new IllegalArgumentException("directory cannot be resolved", e);
      }
      return cache.ttl().isZero()
          ? new FileSecretStore(name, root, maxBytes)
          : new CachingSecretStore(new FileSecretStore(name, root, maxBytes), cache, clock);
    }
  }

  /**
   * The {@code memory} driver.
   *
   * @param store the store
   * @param cache how found values are cached
   */
  public record MemoryStore(MemorySecretStore store, CachePolicy cache) {

    /**
     * A copy with a cache policy, as the other stores have by default: a test of what another
     * replica still sees after a change needs one.
     *
     * @param value the policy
     * @return the copy
     */
    public MemoryStore withCache(CachePolicy value) {
      return new MemoryStore(store, value);
    }

    /** Linear-boot factory method. */
    public SecretStore create(String name, Boot boot) {
      return createWith(boot.config().environment(), boot.monotonicClock());
    }

    private SecretStore createWith(String environment, MonotonicClock clock) {
      if (!environment.equals("local") && !environment.equals("test")) {
        throw new IllegalStateException(
            "the memory secret store is for tests and local development: APP_ENV is '"
                + environment
                + "', not local or test");
      }
      return cache.ttl().isZero() ? store : new CachingSecretStore(store, cache, clock);
    }
  }

  /**
   * The placeholder {@link #platform()} returns; it never builds a store.
   *
   * @param cache unused
   */
  public record PlatformStore(CachePolicy cache) {

    /** Linear-boot factory method; fails naming PlatformSecrets. */
    public SecretStore create(String name, Boot boot) {
      throw new IllegalStateException(BLOCKED);
    }
  }

  /** Wraps a store in the framework's cache using the boot monotonic clock. */
  public static SecretStore cached(SecretStore store, CachePolicy cache, Boot boot) {
    return cache.ttl().isZero()
        ? store
        : new CachingSecretStore(store, cache, boot.monotonicClock());
  }
}
