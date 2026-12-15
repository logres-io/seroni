package io.logres.seroni.redis;

import java.io.File;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.utility.DockerImageName;

/**
 * A real Redis (or Valkey) for one test class. Prefers {@code FW_TEST_REDIS_URL} (when no custom
 * server flags are passed), then a local {@code redis-server} or {@code valkey-server} binary (no
 * Docker required), falling back to Testcontainers only when neither is present.
 */
public final class RedisFixture implements AutoCloseable {

  private final String host;
  private final int port;
  private final @Nullable Runnable onClose;

  private RedisFixture(String host, int port, @Nullable Runnable onClose) {
    this.host = host;
    this.port = port;
    this.onClose = onClose;
  }

  /** Starts a Redis server, optionally with extra server arguments (such as {@code --requirepass}). */
  public static RedisFixture start(String... extraArgs) {
    if (extraArgs.length == 0) {
      String envUrl = System.getenv("FW_TEST_REDIS_URL");
      if (envUrl != null && !envUrl.isBlank()) {
        URI uri = URI.create(envUrl.trim());
        String host = uri.getHost() != null ? uri.getHost() : "127.0.0.1";
        int port = uri.getPort() > 0 ? uri.getPort() : 6379;
        return new RedisFixture(host, port, null);
      }
    }
    String binary = findLocalBinary();
    if (binary != null) {
      return startLocal(binary, extraArgs);
    }
    GenericContainer<?> container =
        new GenericContainer<>(DockerImageName.parse("redis:8-alpine")).withExposedPorts(6379);
    if (extraArgs.length > 0) {
      container.withCommand(extraArgs);
    }
    container.start();
    return new RedisFixture(container.getHost(), container.getMappedPort(6379), container::stop);
  }

  private static RedisFixture startLocal(String binary, String[] extraArgs) {
    try {
      int port = freePort();
      List<String> cmd = new ArrayList<>();
      cmd.add(binary);
      cmd.add("--port");
      cmd.add(String.valueOf(port));
      cmd.add("--bind");
      cmd.add("127.0.0.1");
      cmd.add("--save");
      cmd.add("");
      cmd.add("--appendonly");
      cmd.add("no");
      int startIdx = 0;
      if (extraArgs.length > 0
          && ("redis-server".equals(extraArgs[0]) || "valkey-server".equals(extraArgs[0]))) {
        startIdx = 1;
      }
      for (int i = startIdx; i < extraArgs.length; i++) {
        cmd.add(extraArgs[i]);
      }
      ProcessBuilder pb = new ProcessBuilder(cmd);
      pb.redirectErrorStream(true);
      pb.redirectOutput(ProcessBuilder.Redirect.DISCARD);
      Process process = pb.start();
      waitUntilListening("127.0.0.1", port, process);
      return new RedisFixture("127.0.0.1", port, () -> stopProcess(process));
    } catch (IOException e) {
      throw new IllegalStateException("failed to start local " + binary, e);
    }
  }

  private static void stopProcess(Process process) {
    process.destroy();
    try {
      if (!process.waitFor(2, TimeUnit.SECONDS)) {
        process.destroyForcibly();
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      process.destroyForcibly();
    }
  }

  private static @Nullable String findLocalBinary() {
    List<String> dirs = new ArrayList<>();
    String path = System.getenv("PATH");
    if (path != null) {
      for (String d : Pattern.compile(Pattern.quote(File.pathSeparator)).split(path, -1)) {
        if (!d.isBlank()) {
          dirs.add(d);
        }
      }
    }
    dirs.add("/opt/homebrew/bin");
    dirs.add("/usr/local/bin");
    for (String name : List.of("redis-server", "valkey-server")) {
      for (String dir : dirs) {
        Path candidate = Path.of(dir, name);
        if (Files.isExecutable(candidate)) {
          return candidate.toString();
        }
      }
    }
    return null;
  }

  private static int freePort() throws IOException {
    try (ServerSocket ss = new ServerSocket(0)) {
      return ss.getLocalPort();
    }
  }

  private static void waitUntilListening(String host, int port, Process process) throws IOException {
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
    while (System.nanoTime() < deadline) {
      if (!process.isAlive()) {
        throw new IOException("local redis-server exited early with code " + process.exitValue());
      }
      try (Socket s = new Socket()) {
        s.connect(new InetSocketAddress(host, port), 100);
        return;
      } catch (IOException ignored) {
        try {
          Thread.sleep(20);
        } catch (InterruptedException ie) {
          Thread.currentThread().interrupt();
          throw new IOException("interrupted waiting for redis-server", ie);
        }
      }
    }
    process.destroyForcibly();
    throw new IOException("timed out waiting for local redis-server on " + host + ":" + port);
  }

  /** The host. */
  public String host() {
    return host;
  }

  /** The mapped port. */
  public int port() {
    return port;
  }

  /** A plain URL for database 0. */
  public String url() {
    return "redis://" + host() + ":" + port() + "/0";
  }

  /** Standard environment variables configuring the default {@code default} Redis instance. */
  public java.util.Map<String, String> env() {
    return env("default");
  }

  /** Environment variables configuring a named Redis instance ({@code REDIS_INSTANCES_<NAME>_URL}). */
  public java.util.Map<String, String> env(String instanceName) {
    String key =
        "REDIS_INSTANCES_"
            + instanceName.toUpperCase(java.util.Locale.ROOT).replace('-', '_')
            + "_URL";
    return java.util.Map.of(key, url());
  }

  @Override
  public void close() {
    if (onClose != null) {
      onClose.run();
    }
  }
}
