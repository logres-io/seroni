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

    // database and redis: instances are named in code (env-files contract, section 7); the driver
    // and the default went
    l.add(k("database.instances.*.driver", "database", "nothing: PostgreSQL is the only database driver"));
    l.add(k("redis.instances.*.driver", "redis", "nothing: one Redis driver"));
    l.add(k("database.default", "database", "the first instance named in code: Databases.declare(app, \"main\", ...)"));
    l.add(k("redis.default", "redis", "the first instance named in code: RedisConnections.declare(app, \"main\", ...)"));

    // locks
    String stores =
        "Locks.builder().store(name, Locks.memory(boot) | DatabaseLockStores.store(..) |"
            + " RedisLockStores.store(..))";
    l.add(k("locks.default", "locks", "Locks.builder().defaultStore(name)"));
    for (String s : List.of("driver", "database", "connection", "prefix")) {
      l.add(k("locks.instances.*." + s, "locks", stores));
    }
    l.add(k("locks", "locks", stores));

    // http-client
    String httpClients =
        "ServiceClients.register(ServiceOptions) with app-declared settings for URL and credentials";
    l.add(k("http-clients.default", "http-client", httpClients));
    l.add(k("http-clients", "http-client", httpClients));

    // secrets
    String secretStores =
        "SecretResolver.builder(boot).store(name, SecretStores.env(prefix) | SecretStores.file(directory)),"
            + " with a CachePolicy";
    l.add(k("secrets.default", "secrets", "SecretResolver.builder(boot).defaultStore(name)"));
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
