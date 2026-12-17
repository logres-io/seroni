package io.logres.seroni.examples.locksdemo;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.HealthReport;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Databases;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.locks.WithLockResult;
import io.logres.seroni.locks.database.DatabaseLockStores;
import io.logres.seroni.locks.redis.RedisLockStores;
import io.logres.seroni.redis.RedisConnections;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

/**
 * Starts an application with a database, a Redis and a memory lock store, then takes a lock on
 * every one. Run it with a PostgreSQL and a Redis reachable at the addresses in {@code
 * config/application.yaml}.
 */
public final class LocksDemo {

  private LocksDemo() {}

  /** Declares and starts the locks demo with the given options. */
  public static Running<Locks> start(AppOptions options) {
    App app = App.create("locks-demo", options);
    Databases.declare(app);
    RedisConnections.declare(app);
    Locks.declare(app);
    DatabaseLockStores.declare(app);

    return app.start(
        b -> {
          Databases dbs = Databases.build(b);
          RedisConnections redis = RedisConnections.build(b);
          return Locks.builder()
              .store("main", DatabaseLockStores.store(dbs.defaultInstance(), b))
              .store("shared", RedisLockStores.store(redis.get("default"), "fw:lock:", b))
              .store("local", Locks.memory(b))
              .defaultStore("main")
              .build();
        });
  }

  /** Takes a lock on every configured instance and reports what happened. */
  public static List<String> run(Running<Locks> app) throws InterruptedException {
    List<String> report = new ArrayList<>();
    Locks locks = app.services();
    for (String name : locks.names()) {
      LockStore store = locks.get(name);
      WithLockResult<String> result =
          store.withLock(
              LockKey.service("locks-demo"),
              Duration.ofSeconds(10),
              Duration.ofSeconds(5),
              lease -> "token " + lease.fencingToken());
      String outcome =
          switch (result) {
            case WithLockResult.Completed<String> c -> "completed with " + c.value();
            case WithLockResult.NotAcquired<String> n -> "not acquired";
            case WithLockResult.Lost<String> l -> "lost while running";
          };
      report.add(name + ": " + outcome);
    }
    HealthReport health = app.health().check();
    report.add("health: " + (health.isUp() ? "up" : "DOWN") + " " + health.results().keySet());
    return report;
  }

  /** Starts, runs once and shuts down. */
  public static void main(String[] args) throws InterruptedException {
    try (Running<Locks> app = start(AppOptions.builder().shutdownHook(true).build())) {
      run(app).forEach(System.out::println);
    }
  }
}
