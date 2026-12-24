package io.logres.seroni.redis;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.Instances;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.metrics.Metrics;
import java.net.URI;
import java.net.URISyntaxException;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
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

  /**
   * Declares the {@code redis} module on an application for linear assembly, with its instances
   * named in code (env-files contract, section 7). Each instance's keys are ordinary settings:
   * {@code redis.instances.<name>.url}, {@code .password} (a secret), {@code .timeout} and {@code
   * .pool.max}.
   *
   * @param app the application
   * @param names the instance names; the first is the default. None declares one instance, {@code
   *     main}.
   * @throws IllegalArgumentException for a name that is not a valid key segment, or one given twice
   */
  public static void declare(App app, String... names) {
    Declarer d = app.module(ID);
    Map<String, InstanceSettings> byName = new LinkedHashMap<>();
    for (String name : Instances.names(ID, names)) {
      byName.put(name, InstanceSettings.declare(d, name));
    }
    d.contribute(Declared.class, new Declared(byName));
  }

  /** The instances the application named and their declared settings, contributed by {@link #declare}. */
  record Declared(Map<String, InstanceSettings> instances) {}

  /** The declared settings of one instance: {@code redis.instances.<name>.*}. */
  record InstanceSettings(
      Setting<String> url,
      Setting<Duration> timeout,
      Setting<Integer> poolMax,
      Setting<Secret> password) {

    static InstanceSettings declare(Declarer d, String name) {
      String p = "redis.instances." + name + ".";
      return new InstanceSettings(
          d.declare(
              Setting.string(p + "url")
                  .asRequired()
                  .describedAs("Redis URL: redis:// or rediss://, with the database number as the path.")),
          d.declare(
              Setting.duration(p + "timeout")
                  .withDefault(Duration.ofSeconds(2))
                  .checked(
                      v ->
                          !v.isPositive() || v.compareTo(MAX_TIMEOUT) > 0
                              ? "must be more than 0 and at most 5m, was " + v
                              : null)
                  .describedAs("Time allowed to connect, wait for a connection and answer (up to 5m).")),
          d.declare(
              Setting.integer(p + "pool.max")
                  .withDefault(16)
                  .checked(v -> v < 1 || v > MAX_POOL ? "must be 1 to 1000, was " + v : null)
                  .describedAs("Most connections the pool holds (1 to 1000).")),
          d.declare(
              Setting.secret(p + "password")
                  .describedAs("Redis password; it replaces any password in the URL.")));
    }
  }

  /** Builds all declared {@code redis} instances, registers health checks, and closes pools on shutdown. */
  public static RedisConnections build(Boot boot) {
    Map<String, InstanceSettings> declared =
        boot.contributions(Declared.class).stream()
            .findFirst()
            .map(Declared::instances)
            .orElseThrow(() -> new IllegalStateException("RedisConnections.declare(app) was not called"));
    Instances<RedisConnection> instances =
        Instances.build(
            RedisConnection.class,
            ID,
            List.copyOf(declared.keySet()),
            (name, built) ->
                createInstance(
                    name, java.util.Objects.requireNonNull(declared.get(name)), boot.config(), boot.monotonicClock(), boot.metrics()));
    RedisConnections connections = new RedisConnections(instances);
    boot.onClose(ID, connections);
    for (String name : connections.names()) {
      RedisConnection connection = connections.get(name);
      boot.health().add("redis:" + name, connection::ping);
    }
    return connections;
  }

  static RedisConnection createInstance(
      String name, InstanceSettings in, Config config, MonotonicClock clock, Metrics metrics) {
    String url = config.get(in.url());
    Duration timeout = config.get(in.timeout());
    int poolMax = config.get(in.poolMax());
    Secret passwordKey = config.find(in.password()).orElse(null);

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
   * @return the first instance named in code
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
