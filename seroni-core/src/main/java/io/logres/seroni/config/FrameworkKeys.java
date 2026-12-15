package io.logres.seroni.config;

import java.util.ArrayList;
import java.util.List;

/**
 * The framework's removed keys (config-and-code contract, section 8): keys of things an application
 * can have many of, which are now defined in code, and driver keys. Kept in one place, in core,
 * so a leftover key fails start-up even when the module it belonged to is no longer listed. Most
 * specific patterns first: a key is reported with the first pattern it matches.
 */
final class FrameworkKeys {

  private FrameworkKeys() {}

  static final List<RemovedKey> REMOVED = build();

  private static List<RemovedKey> build() {
    List<RemovedKey> l = new ArrayList<>();

    // database and redis: instances are connections and stay configuration; only the driver went
    l.add(k("database.instances.*.driver", "database", "nothing: PostgreSQL is the only database driver"));
    l.add(k("redis.instances.*.driver", "redis", "nothing: one Redis driver"));

    // locks
    String stores =
        "LocksModule.builder().store(name, LockStores.memory() | DatabaseLockStores.database(..) |"
            + " RedisLockStores.redis(..))";
    l.add(k("locks.default", "locks", "LocksModule.builder().defaultStore(name)"));
    for (String s : List.of("driver", "database", "connection", "prefix")) {
      l.add(k("locks.instances.*." + s, "locks", stores));
    }
    l.add(k("locks", "locks", stores));

    // http-client
    String named = "nothing: clients are named in code, HttpClientModule.builder().client(name, options)";
    l.add(k("http-clients.default", "http-client", named));
    l.add(k("http-clients.instances.*.driver", "http-client", named));
    l.add(k("http-clients.instances.*.connect-timeout", "http-client", "HttpClientOptions.withConnectTimeout(Duration)"));
    l.add(k("http-clients.instances.*.request-timeout", "http-client", "HttpClientOptions.withRequestTimeout(Duration)"));
    l.add(k("http-clients.instances.*.max-response-bytes", "http-client", "HttpClientOptions.withMaxResponseBytes(long)"));
    for (String s : List.of("max-attempts", "initial-backoff", "max-backoff", "max-retry-after")) {
      l.add(k("http-clients.instances.*.retry." + s, "http-client", "HttpClientOptions.withRetry(RetryPolicy)"));
    }
    l.add(k("http-clients.instances.*.retry", "http-client", "HttpClientOptions.withRetry(RetryPolicy)"));
    for (String s : List.of("type", "method", "scope", "audience", "name")) {
      l.add(k("http-clients.instances.*.auth." + s, "http-client", "HttpClientOptions.withAuth(ClientAuth)"));
    }

    // secrets
    String secretStores =
        "SecretsModule.builder().store(name, SecretStores.env(prefix) | SecretStores.file(directory)),"
            + " with a CachePolicy";
    l.add(k("secrets.default", "secrets", "SecretsModule.builder().defaultStore(name)"));
    for (String s : List.of("driver", "directory", "prefix", "max-bytes", "cache-ttl", "cache-max")) {
      l.add(k("secrets.instances.*." + s, "secrets", secretStores));
    }
    l.add(k("secrets", "secrets", secretStores));

    // rate limits (MA item 10)
    String limiters = "MemoryRateLimiter.create or RedisRateLimiter.create, built in code";
    l.add(k("rate-limits.default", "rate-limit", limiters));
    for (String s : List.of("driver", "limit", "period", "burst", "max-keys", "connection", "prefix")) {
      l.add(k("rate-limits.instances.*." + s, "rate-limit", limiters));
    }
    l.add(k("rate-limits", "rate-limit", limiters));

    return List.copyOf(l);
  }

  private static RemovedKey k(String pattern, String module, String movedTo) {
    return new RemovedKey(pattern, module, movedTo);
  }
}
