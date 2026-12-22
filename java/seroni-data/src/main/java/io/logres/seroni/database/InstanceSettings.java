package io.logres.seroni.database;

import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.core.Declarer;
import java.time.Duration;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The declared settings of one database instance: {@code database.instances.<name>.*} (env-files
 * contract, section 7; config-and-code contract, section 3.2). Their environment variables are
 * {@code DATABASE_INSTANCES_<NAME>_URL} and so on.
 */
record InstanceSettings(
    Setting<String> url,
    Setting<String> username,
    Setting<Secret> password,
    Setting<Integer> poolMax,
    Setting<Integer> poolMinIdle,
    Setting<Duration> poolConnectTimeout,
    Setting<Duration> poolLoginTimeout,
    Setting<Duration> poolIdleTimeout,
    Setting<Duration> poolMaxLifetime,
    Setting<Duration> poolKeepalive,
    Setting<Duration> poolLeakDetection,
    Setting<Boolean> migrate) {

  /** Declares the settings of one instance on the module. */
  static InstanceSettings declare(Declarer d, String name) {
    String p = "database.instances." + name + ".";
    return new InstanceSettings(
        d.declare(
            Setting.string(p + "url")
                .asRequired()
                .describedAs("JDBC URL of the database, for example jdbc:postgresql://localhost:5432/app.")),
        d.declare(Setting.string(p + "username").withDefault("").describedAs("Database user.")),
        d.declare(Setting.secret(p + "password").describedAs("Database password.")),
        d.declare(
            Setting.integer(p + "pool.max")
                .withDefault(10)
                .checked(range("must be 1 to " + Databases.MAX_POOL + ", was ", 1, Databases.MAX_POOL))
                .describedAs("Most connections the pool holds (1 to 1000).")),
        d.declare(
            Setting.integer(p + "pool.min-idle")
                .withDefault(1)
                .checked(v -> v < 0 ? "must be 0 to pool.max, was " + v : null)
                .describedAs("Connections the pool keeps open when idle (0 to pool.max).")),
        d.declare(
            Setting.duration(p + "pool.connect-timeout")
                .withDefault(Duration.ofSeconds(5))
                .checked(
                    v ->
                        v.compareTo(Databases.MIN_CONNECT_TIMEOUT) < 0
                                || v.compareTo(Databases.MAX_CONNECT_TIMEOUT) > 0
                            ? "must be 250ms to 5m, was " + v
                            : null)
                .describedAs("How long a caller waits for a free connection (250ms to 5m).")),
        d.declare(
            Setting.duration(p + "pool.login-timeout")
                .withDefault(Databases.DEFAULT_LOGIN_TIMEOUT)
                .checked(
                    v ->
                        v.compareTo(Databases.MIN_LOGIN_TIMEOUT) < 0
                                || v.compareTo(Databases.MAX_LOGIN_TIMEOUT) > 0
                                || v.toMillis() % 1000 != 0
                            ? "must be 1s to 5m in whole seconds, was " + v
                            : null)
                .describedAs("How long the driver waits for one connection attempt (1s to 5m, whole seconds).")),
        d.declare(
            Setting.duration(p + "pool.idle-timeout")
                .withDefault(VirtualConnectionPool.DEFAULT_IDLE_TIMEOUT)
                .checked(notNegative("pool.idle-timeout"))
                .describedAs("How long an unused connection stays open above min-idle.")),
        d.declare(
            Setting.duration(p + "pool.max-lifetime")
                .withDefault(VirtualConnectionPool.DEFAULT_MAX_LIFETIME)
                .checked(notNegative("pool.max-lifetime"))
                .describedAs("How long a connection lives before it is replaced.")),
        d.declare(
            Setting.duration(p + "pool.keepalive")
                .withDefault(Duration.ZERO)
                .checked(notNegative("pool.keepalive"))
                .describedAs("How often an idle connection is tested; 0 turns it off.")),
        d.declare(
            Setting.duration(p + "pool.leak-detection")
                .withDefault(Duration.ZERO)
                .checked(notNegative("pool.leak-detection"))
                .describedAs("How long a connection may be held before it is reported; 0 turns it off.")),
        d.declare(
            Setting.bool(p + "migrate")
                .withDefault(true)
                .describedAs("Whether the default instance runs the application's migrations at start-up.")));
  }

  private static Function<Integer, @Nullable String> range(String prefix, int lo, int hi) {
    return v -> v < lo || v > hi ? prefix + v : null;
  }

  private static Function<Duration, @Nullable String> notNegative(String name) {
    return v -> v.isNegative() ? "must be >= 0s, was " + v : null;
  }
}
