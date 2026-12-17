package io.logres.seroni.redis;

import io.logres.seroni.config.InstanceConfig;
import io.logres.seroni.config.Secret;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Instances;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.metrics.Metrics;
import java.net.URI;
import java.net.URISyntaxException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.apache.commons.pool2.impl.GenericObjectPoolConfig;
import redis.clients.jedis.Connection;
import redis.clients.jedis.DefaultJedisClientConfig;
import redis.clients.jedis.HostAndPort;
import redis.clients.jedis.JedisClientConfig;
import redis.clients.jedis.RedisClient;
import redis.clients.jedis.executors.DefaultCommandExecutor;
import redis.clients.jedis.providers.PooledConnectionProvider;

/** The registry of named Redis connections. */
public final class RedisConnections implements AutoCloseable {

  /** The module id. */
  public static final String ID = "redis";

  /** The longest {@code timeout} accepted. */
  static final Duration MAX_TIMEOUT = Duration.ofMinutes(5);

  /** The largest {@code pool.max} accepted. */
  static final int MAX_POOL = 1000;

  private final Instances<RedisConnection> instances;

  RedisConnections(Instances<RedisConnection> instances) {
    this.instances = instances;
  }

  /** Declares the {@code redis} module on an application for linear assembly. */
  public static void declare(App app) {
    app.module(ID);
  }

  /** Builds all configured {@code redis} instances, registers health checks, and closes pools on shutdown. */
  public static RedisConnections build(Boot boot) {
    Instances<RedisConnection> instances =
        Instances.build(
            RedisConnection.class,
            ID,
            "redis",
            boot.config(),
            (name, section, built) ->
                createInstance(name, section, boot.monotonicClock(), boot.metrics()));
    RedisConnections connections = new RedisConnections(instances);
    boot.onClose(ID, connections);
    for (String name : connections.names()) {
      RedisConnection connection = connections.get(name);
      boot.health().add("redis:" + name, connection::ping);
    }
    return connections;
  }

  static RedisConnection createInstance(
      String name, InstanceConfig config, MonotonicClock clock, Metrics metrics) {
    String url = config.string("url");
    Duration timeout = config.duration("timeout", Duration.ofSeconds(2));
    InstanceConfig poolSection = config.section("pool");
    int poolMax = poolSection.integer("max", 16);
    Secret passwordKey = config.findSecret("password").orElse(null);

    // Checked before any connection is opened.
    List<Problem> problems = new ArrayList<>();
    if (!timeout.isPositive() || timeout.compareTo(MAX_TIMEOUT) > 0) {
      problems.add(outOfRange(config, "timeout", "must be more than 0 and at most 5m, was " + timeout));
    }
    if (poolMax < 1 || poolMax > MAX_POOL) {
      problems.add(outOfRange(poolSection, "max", "must be 1 to 1000, was " + poolMax));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }

    URI uri;
    try {
      uri = new URI(url);
    } catch (URISyntaxException e) {
      // The URL may carry a password, so the cause is not attached or echoed.
      throw new IllegalArgumentException("redis instance '" + name + "': url is not a valid URI");
    }
    String scheme = uri.getScheme();
    if (scheme == null || !(scheme.equals("redis") || scheme.equals("rediss"))) {
      throw new IllegalArgumentException(
          "redis instance '" + name + "': url must start with redis:// or rediss://");
    }
    String host = uri.getHost();
    if (host == null) {
      throw new IllegalArgumentException("redis instance '" + name + "': url has no host");
    }
    int port = uri.getPort() < 0 ? 6379 : uri.getPort();

    String user = null;
    String password = null;
    String userInfo = uri.getUserInfo();
    if (userInfo != null) {
      int colon = userInfo.indexOf(':');
      if (colon < 0) {
        password = userInfo;
      } else {
        String u = userInfo.substring(0, colon);
        user = u.isEmpty() ? null : u;
        password = userInfo.substring(colon + 1);
      }
    }
    if (passwordKey != null) {
      password = passwordKey.reveal();
    }
    int database = 0;
    String path = uri.getPath();
    if (path != null && path.length() > 1) {
      try {
        database = Integer.parseInt(path.substring(1));
      } catch (NumberFormatException e) {
        throw new IllegalArgumentException(
            "redis instance '" + name + "': the url path must be a database number");
      }
    }

    int millis = (int) Math.min(Integer.MAX_VALUE, timeout.toMillis());
    DefaultJedisClientConfig.Builder clientConfig =
        DefaultJedisClientConfig.builder()
            .timeoutMillis(millis)
            .database(database)
            .ssl(scheme.equals("rediss"));
    if (user != null) {
      clientConfig.user(user);
    }
    if (password != null) {
      clientConfig.password(password);
    }
    GenericObjectPoolConfig<Connection> pool = new GenericObjectPoolConfig<>();
    pool.setMaxTotal(poolMax);
    pool.setMaxIdle(poolMax);
    pool.setMaxWait(timeout);

    JedisClientConfig builtConfig = clientConfig.build();
    HostAndPort endpoint = new HostAndPort(host, port);
    PooledConnectionProvider provider = new PooledConnectionProvider(endpoint, builtConfig, pool);
    TracingCommandExecutor executor =
        new TracingCommandExecutor(
            new DefaultCommandExecutor(provider),
            name,
            host,
            port,
            database,
            clock,
            metrics);

    RedisClient client =
        RedisClient.builder()
            .hostAndPort(endpoint)
            .clientConfig(builtConfig)
            .connectionProvider(provider)
            .commandExecutor(executor)
            .build();
    RedisConnection connection = new RedisConnection(name, client);
    try {
      connection.ping();
    } catch (RuntimeException e) {
      client.close();
      throw new IllegalStateException(
          "cannot reach redis instance '" + name + "' at " + host + ":" + port, e);
    }
    return connection;
  }

  private static Problem outOfRange(InstanceConfig section, String key, String message) {
    return new Problem(ID, section.path() + "." + key, section.sourceOf(key), message, null);
  }

  /**
   * Returns the named connection.
   *
   * @param name the instance name
   * @return the connection
   * @throws IllegalArgumentException naming the known instances when there is no such instance
   */
  public RedisConnection get(String name) {
    return instances.get(name);
  }

  /**
   * The default connection.
   *
   * @return the instance named by {@code redis.default}, or the only instance
   * @throws IllegalStateException when no instance is configured
   */
  public RedisConnection defaultInstance() {
    return instances.defaultInstance();
  }

  /**
   * The configured instance names.
   *
   * @return names in configuration order
   */
  public Set<String> names() {
    return instances.names();
  }

  /** Closes every pool. */
  @Override
  public void close() {
    instances.close();
  }
}
