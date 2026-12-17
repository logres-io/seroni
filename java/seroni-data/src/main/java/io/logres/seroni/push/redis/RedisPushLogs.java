package io.logres.seroni.push.redis;

import io.logres.seroni.core.Boot;
import io.logres.seroni.push.Log;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.redis.RedisConnection;
import io.logres.seroni.redis.RedisConnections;

/**
 * Selects the Redis log driver (A2) for {@code push.driver=redis}, chosen in code like the lock
 * stores. The connection is configuration: the Redis instance {@code push.redis-instance}, or the
 * default instance when it is not set.
 */
public final class RedisPushLogs {

  /** The longest prefix accepted. */
  public static final int MAX_PREFIX_LENGTH = 100;

  private RedisPushLogs() {}

  /** Creates a Redis push log for linear boot using {@code push.redis-instance} (or default). */
  public static Log create(RedisConnections connections, Boot boot) {
    return create(connections, "", boot);
  }

  /** Creates a Redis push log for linear boot with a key prefix. */
  public static Log create(RedisConnections connections, String prefix, Boot boot) {
    if (prefix.length() > MAX_PREFIX_LENGTH) {
      throw new IllegalArgumentException("prefix must be at most 100 characters");
    }
    String instance = boot.config().find(Pushes.REDIS_INSTANCE).orElse("");
    RedisConnection chosen;
    if (instance.isEmpty()) {
      try {
        chosen = connections.defaultInstance();
      } catch (IllegalStateException e) {
        throw new IllegalStateException("push.driver is redis, but no Redis instance is configured", e);
      }
    } else {
      try {
        chosen = connections.get(instance);
      } catch (IllegalArgumentException e) {
        throw new IllegalArgumentException("push.redis-instance: " + e.getMessage(), e);
      }
    }
    return new RedisPushLog(chosen.client(), prefix);
  }
}
