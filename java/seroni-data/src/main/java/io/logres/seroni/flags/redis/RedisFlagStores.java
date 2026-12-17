package io.logres.seroni.flags.redis;

import io.logres.seroni.flags.Flags;
import io.logres.seroni.redis.RedisConnection;

/** Factory for the Redis feature-flag driver ({@code redis}). */
public final class RedisFlagStores {

  public static final String DEFAULT_PREFIX = "fw:flags:";
  public static final int MAX_PREFIX_LENGTH = 100;

  private RedisFlagStores() {}

  /** Linear boot driver factory backed by the given {@link RedisConnection}. */
  public static Flags.BootDriverFactory driver(RedisConnection connection) {
    return driver(connection, DEFAULT_PREFIX);
  }

  /** Linear boot driver factory backed by the given {@link RedisConnection} and key prefix. */
  public static Flags.BootDriverFactory driver(RedisConnection connection, String prefix) {
    if (prefix.isBlank() || prefix.length() > MAX_PREFIX_LENGTH) {
      throw new IllegalArgumentException(
          "flagsredis: prefix must not be blank and at most 100 characters");
    }
    return (boot, definitions) -> {
      RedisFlagStore store = new RedisFlagStore(connection.client(), prefix, boot.clock());
      if (!definitions.isEmpty()) {
        store.syncDefinitions(definitions);
      }
      return new Flags.Driver(store, store, "redis");
    };
  }
}
