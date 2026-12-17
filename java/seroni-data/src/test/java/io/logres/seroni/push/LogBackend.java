package io.logres.seroni.push;

import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Partitions;
import java.util.List;
import java.util.Map;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * Where a test's nodes keep the log: the contract tests of push contract section 14 run once per
 * driver, and a driver's module supplies its backend (the Postgres one is here, the Redis one in
 * {@code framework-push-redis}). The outbox and the locks are always on the Postgres database.
 */
interface LogBackend extends AutoCloseable {

  /** Sections added to a node's {@code application.yaml} (empty for the Postgres driver). */
  default String yaml() {
    return "";
  }

  /** Environment added to a node's. */
  default Map<String, String> env() {
    return Map.of();
  }

  /**
   * Declares backend dependencies on the application before push: A1 declares the partition
   * manager; A2 declares Redis.
   */
  default void declare(App app) {}

  /**
   * Builds backend dependencies and wires them onto {@link Pushes.Builder}; returns the built
   * {@link Partitions} if any.
   */
  default @Nullable Partitions build(Boot boot, Databases dbs, Pushes.Builder builder) {
    return null;
  }

  /**
   * What a log without an application around it ({@link #bare}) needs on the database, whose push
   * tables exist: A1 has the partition manager create the partitions of the day of
   * {@link TestNode#BEGIN}, which the relays of {@link BareDb} stamp. Nothing for a log outside the
   * database.
   */
  default void prepare(PostgresFixture pg) {}

  /** A log on the backend without an application around it (the relay tests). */
  Log bare(DataSource database);

  /** A backend for another test case that shares nothing with this one's log. */
  default LogBackend fresh() {
    return this;
  }

  /** Whether log ids have no gaps (A1: the counter row of {@code fw_push_log_head}; A2: the Redis entry ids). */
  boolean contiguousIds();

  /**
   * How an entry of the platform client is stored by the driver: {@code "<null>"} for A1's NULL
   * column, {@code ""} for A2's empty field.
   */
  String platformClientStored();

  /** The client of each entry as the driver stores it, in id order. */
  List<String> storedClients(TestNode node);

  /**
   * Removes the entries with an id up to {@code id}, as retention would (and what the driver then
   * reports as trimmed): A1 moves the edge below which no row is read, A2 deletes.
   */
  void deleteUpTo(TestNode node, long id);

  /**
   * Writes the replay vector's entries into the log with their ids; {@code trimmed} is the highest
   * id retention deleted (A2: the entry is added and deleted; A1: the rows start above it, and the
   * head row gets the highest id as the relay's append would give it). A1 stamps the rows with the
   * node's clock, whose day has a partition, whatever the entries say.
   */
  void load(TestNode node, List<Entry> entries, long trimmed);

  /** The time the driver's own clock reads at the start of a test: A1 stamps the relay's clock, A2 uses the server's. */
  default java.time.Instant clockStart() {
    return TestNode.BEGIN;
  }

  @Override
  default void close() {}
}
