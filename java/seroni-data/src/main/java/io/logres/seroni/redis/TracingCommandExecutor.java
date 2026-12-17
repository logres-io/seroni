package io.logres.seroni.redis;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Locale;
import redis.clients.jedis.CommandObject;
import redis.clients.jedis.executors.CommandExecutor;

/**
 * Decorates Jedis's {@link CommandExecutor} to emit {@link Kind#CLIENT} trace spans and Prometheus
 * metrics ({@code fw_redis_command_duration_seconds}, {@code fw_redis_command_errors_total}) for
 * every Redis command. Never records keys, arguments, or values.
 */
final class TracingCommandExecutor implements CommandExecutor {

  private final CommandExecutor delegate;
  private final String instance;
  private final String host;
  private final int port;
  private final String database;
  private final MonotonicClock clock;
  private final Timer duration;
  private final Counter errors;

  TracingCommandExecutor(
      CommandExecutor delegate,
      String instance,
      String host,
      int port,
      int database,
      MonotonicClock clock,
      Metrics metrics) {
    this.delegate = delegate;
    this.instance = instance;
    this.host = host;
    this.port = port;
    this.database = Integer.toString(database);
    this.clock = clock;
    this.duration =
        metrics.timer(
            "fw_redis_command_duration_seconds",
            "Duration of Redis commands by instance and command.",
            "instance",
            "command");
    this.errors =
        metrics.counter(
            "fw_redis_command_errors_total",
            "Failed Redis commands by instance and command.",
            "instance",
            "command");
  }

  @Override
  public <T> T executeCommand(CommandObject<T> commandObject) {
    String cmd = commandName(commandObject);
    Span active = Trace.current();
    Span span =
        active == Span.none()
            ? Span.none()
            : active.child(
                Kind.CLIENT,
                "redis " + cmd,
                Attr.string("db.system.name", "redis"),
                Attr.string("db.operation.name", cmd),
                Attr.string("fw.redis.instance", instance),
                Attr.string("server.address", host),
                Attr.integer("server.port", port),
                Attr.string("db.namespace", database));
    long start = clock.nanos();
    try {
      return delegate.executeCommand(commandObject);
    } catch (RuntimeException e) {
      errors.labels(instance, cmd).inc();
      span.fail(e);
      throw e;
    } finally {
      duration.labels(instance, cmd).record(Duration.ofNanos(clock.nanos() - start));
      span.end();
    }
  }

  @Override
  public void close() {
    try {
      delegate.close();
    } catch (Exception ignored) {
      // Jedis CommandExecutor.close throws Exception only in signature
    }
  }

  private static String commandName(CommandObject<?> commandObject) {
    byte[] raw = commandObject.getArguments().getCommand().getRaw();
    if (raw == null || raw.length == 0) {
      return "UNKNOWN";
    }
    return new String(raw, StandardCharsets.US_ASCII).toUpperCase(Locale.ROOT);
  }
}
