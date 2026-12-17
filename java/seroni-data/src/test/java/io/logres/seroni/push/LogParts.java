package io.logres.seroni.push;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Partitions;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.InstantSource;
import java.util.Map;

/**
 * The partition manager with the log's table ({@link Pushes#logTable()}) on a database, outside
 * a node: a test that drives {@link PostgresLog} or a relay itself gets the partitions of the
 * clock's day and the three after it when this starts, and more with {@link Partitions#ensure} or
 * {@link Partitions#pass}. The push tables must exist ({@link BareDb#migrate}). The clock is the
 * one the test stamps its rows with: an insert at an instant without a partition fails.
 */
final class LogParts implements AutoCloseable {

  final Running<Partitions> app;
  final Partitions partitions;
  private final Path dir;

  private LogParts(Running<Partitions> app, Path dir) {
    this.app = app;
    this.partitions = app.services();
    this.dir = dir;
  }

  static LogParts start(PostgresFixture pg, InstantSource clock) {
    try {
      Path dir = Files.createTempDirectory("push-log-parts");
      Files.writeString(
          dir.resolve("application.yaml"),
          """
          database:
            default: main
            instances:
              main: { url: "%s", username: %s, password: %s }
          """
              .formatted(pg.jdbcUrl(), pg.username(), pg.password()),
          StandardCharsets.UTF_8);
      App fw =
          App.create(
              "push-log-parts",
              AppOptions.builder()
                  .configDirectory(dir)
                  .environment(Map.of("APP_ENV", "test"))
                  .instantSource(clock)
                  .shutdownHook(false)
                  .build());
      Databases.declare(fw);
      Partitions.declare(fw);
      Running<Partitions> app =
          fw.start(
              b -> {
                Databases dbs = Databases.build(b);
                return Partitions.builder(b, dbs).table(Pushes.logTable()).build();
              });
      return new LogParts(app, dir);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  @Override
  public void close() {
    app.close();
    try {
      Files.deleteIfExists(dir.resolve("application.yaml"));
      Files.deleteIfExists(dir);
    } catch (IOException e) {
      // a temporary directory left behind
    }
  }
}
