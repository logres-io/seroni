package io.logres.seroni.push;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCases;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.InstantSource;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Consumer;

/**
 * An application of a service that uses push: the database, the use-case runner and the push
 * module, with no HTTP server and no hub, as a service has no push host.
 */
final class PushApp implements AutoCloseable {

  /** The TEST key of conformance/push/tickets.json: never use it for anything real. */
  static final String KEY_CURRENT = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc";

  static final String KEY_PREVIOUS = "test-2025-z:aMAmPCO41Sx6WwDvG_MWCgxTdygpi14ynrtSTxTfFrM";

  /** The tests' fixed clock, on a whole second. */
  static final Instant NOW = Instant.parse("2026-11-08T12:00:00Z");

  static final ClientId ACME = new ClientId("acme");

  record Services(Database db, UseCases useCases, Events events, Pushes pushes) {}

  /** How a test starts the application. */
  record Config(Map<String, String> env, Consumer<Pushes.Builder> push, String application) {

    static Config defaults() {
      return new Config(Map.of(), b -> {}, "test");
    }

    Config withEnv(String... pairs) {
      Map<String, String> m = new HashMap<>(env);
      for (int i = 0; i + 1 < pairs.length; i += 2) {
        m.put(pairs[i], pairs[i + 1]);
      }
      return new Config(m, push, application);
    }

    Config withPush(Consumer<Pushes.Builder> p) {
      return new Config(env, p, application);
    }
  }

  final Running<Services> app;

  private PushApp(Running<Services> app) {
    this.app = app;
  }

  Services services() {
    return app.services();
  }

  Pushes pushes() {
    return app.services().pushes();
  }

  Database db() {
    return app.services().db();
  }

  /** The rules every test application declares unless the test sets its own. */
  static void defaultRules(Pushes.Builder b, String application) {
    b.topic(application + ":order:{id}", application + ":order:view");
    b.topic(application + ":user:{principal}");
    b.publicTopic(application + ":public");
  }

  static PushApp start(PostgresFixture pg, Path dir, Config config) throws IOException {
    Files.createDirectories(dir);
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    Map<String, String> env = new HashMap<>();
    env.put("APP_ENV", "test");
    env.put("PUSH_TICKET_KEY", KEY_CURRENT + "," + KEY_PREVIOUS);
    env.putAll(config.env());
    InstantSource clock = () -> NOW;
    App fw =
        App.create(
            config.application(),
            AppOptions.builder().configDirectory(dir).environment(env).instantSource(clock).shutdownHook(false).build());
    Databases.declare(fw);
    UseCases.declare(fw);
    Pushes.declare(fw);
    Running<Services> running =
        fw.start(
            b -> {
              Database db = Databases.build(b).defaultInstance();
              UseCases useCases = UseCases.build(b, db);
              Events events = Events.create(b);
              Pushes.Builder pb =
                  Pushes.builder(b, db).application(new ApplicationCode(config.application())).useCases(useCases);
              defaultRules(pb, config.application());
              config.push().accept(pb);
              return new Services(db, useCases, events, pb.build());
            });
    return new PushApp(running);
  }

  @Override
  public void close() {
    app.close();
  }
}
