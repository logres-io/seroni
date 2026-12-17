package io.logres.seroni.locks.redis;

import io.logres.seroni.core.Boot;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.redis.RedisConnection;

/**
 * The {@code redis} lock driver (locks contract section 5), chosen in code (config-and-code
 * contract, section 3.4).
 */
public final class RedisLockStores {

  /** The default key prefix. */
  public static final String DEFAULT_PREFIX = "fw:lock:";

  /** The longest prefix accepted. */
  public static final int MAX_PREFIX_LENGTH = 100;

  private RedisLockStores() {}

  /** Creates a Redis-backed {@link LockStore} directly during linear boot with the default prefix. */
  public static LockStore store(RedisConnection connection, Boot boot) {
    return store(connection, DEFAULT_PREFIX, boot);
  }

  /** Creates a Redis-backed {@link LockStore} directly during linear boot with a custom prefix. */
  public static LockStore store(RedisConnection connection, String prefix, Boot boot) {
    if (prefix.isBlank() || prefix.length() > MAX_PREFIX_LENGTH) {
      throw new IllegalArgumentException("prefix must not be blank and at most 100 characters");
    }
    return new LockStore(new RedisLockDriver(connection.client(), prefix), boot.monotonicClock());
  }
}
