package io.logres.seroni.flowcatalyst;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.locks.Locks;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.time.InstantSource;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Consumer;
import org.jspecify.annotations.Nullable;

/** Starts an application with the FlowCatalyst linear API and receivers, for receiver tests. */
final class Receiving {

  /** The signing secret the tests configure. Not a real secret. */
  static final String SECRET = "whsec-test-only";

  /** The time the tests run at. */
  static final Instant NOW = Instant.parse("2026-10-09T12:00:00.000Z");

  /** {@link #NOW} as the platform formats it. */
  static final String TS = "2026-10-09T12:00:00.000Z";

  /** Built services held by a running receiver test app. */
  record Rig(
      FlowCatalyst.Service fc,
      Routes routes,
      @Nullable Database database,
      @Nullable Locks locks) {

    PlatformClient client() {
      return fc.client();
    }

    Receivers receivers() {
      return fc.receivers();
    }

    DefinitionSync sync() {
      return fc.sync();
    }

    DefinitionCatalog catalog() {
      return fc.catalog();
    }
  }

  private Receiving() {}

  static Map<String, String> env(FakePlatform platform, String... extra) {
    Map<String, String> env = new HashMap<>();
    env.put("FLOWCATALYST_BASE_URL", platform.baseUrl());
    env.put("FLOWCATALYST_APPLICATION", "orders");
    env.put("FLOWCATALYST_CLIENT_ID", FakePlatform.CLIENT_ID);
    env.put("FLOWCATALYST_CLIENT_SECRET", FakePlatform.CLIENT_SECRET);
    env.put("FLOWCATALYST_RECEIVERS_SIGNING_SECRET", SECRET);
    for (int i = 0; i < extra.length; i += 2) {
      if (extra[i + 1] == null) {
        env.remove(extra[i]);
      } else {
        env.put(extra[i], extra[i + 1]);
      }
    }
    return env;
  }

  static Running<Rig> start(Path dir, Map<String, String> env, InstantSource clock) {
    return start(dir, env, clock, MonotonicClock.system(), null);
  }

  static Running<Rig> start(
      Path dir, Map<String, String> env, InstantSource clock, @Nullable Consumer<Receivers> handlers) {
    return start(dir, env, clock, MonotonicClock.system(), handlers);
  }

  static Running<Rig> start(
      Path dir,
      Map<String, String> env,
      InstantSource clock,
      MonotonicClock monotonic,
      @Nullable Consumer<Receivers> handlers) {
    return start(dir, env, clock, monotonic, false, false, handlers);
  }

  static Running<Rig> start(
      Path dir,
      Map<String, String> env,
      InstantSource clock,
      MonotonicClock monotonic,
      boolean withDatabase,
      boolean withMemoryLocks,
      @Nullable Consumer<Receivers> handlers) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(env)
                .instantSource(clock)
                .monotonicClock(monotonic)
                .build());
    if (withDatabase) {
      Databases.declare(fw);
    }
    if (withMemoryLocks) {
      Locks.declare(fw);
    }
    FlowCatalyst.declare(fw);
    return fw.start(
        b -> {
          Routes routes = new Routes();
          Database db = withDatabase ? Databases.build(b).defaultInstance() : null;
          Locks locks = withMemoryLocks ? Locks.builder().store("local", Locks.memory(b)).build() : null;
          FlowCatalyst.Service fc =
              FlowCatalyst.builder(b).routes(routes).database(db).locks(locks).build();
          if (handlers != null) {
            handlers.accept(fc.receivers());
          }
          return new Rig(fc, routes, db, locks);
        });
  }

  static TestClient client(Running<Rig> app) {
    return TestClient.of(app.services().routes());
  }

  static String sign(String secret, String timestamp, String body) {
    return DeliverySignature.hmacHex(secret, timestamp, body.getBytes(StandardCharsets.UTF_8));
  }
}
