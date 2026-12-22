package io.logres.seroni.core;

import io.logres.seroni.trace.Exporter;
import java.io.PrintStream;
import java.nio.file.Path;
import java.time.InstantSource;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * Options for creating an application with {@link App#create(String, AppOptions)}. Defaults suit
 * production (the working directory for {@code .env} files, process environment, system clocks,
 * stdout); tests override what
 * they need.
 */
public final class AppOptions {

  private static final AppOptions DEFAULTS = builder().build();

  private final Path configDirectory;
  private final Map<String, String> defaults;
  private final Map<String, String> environment;
  private final InstantSource instantSource;
  private final MonotonicClock monotonicClock;
  private final @Nullable String version;
  private final @Nullable Exporter traceExporter;
  private final PrintStream output;
  private final boolean shutdownHook;

  private AppOptions(Builder b) {
    this.configDirectory = b.configDirectory;
    this.defaults = Map.copyOf(b.defaults);
    this.environment = Map.copyOf(b.environment);
    this.instantSource = b.instantSource;
    this.monotonicClock = b.monotonicClock;
    this.version = b.version;
    this.traceExporter = b.traceExporter;
    this.output = b.output;
    this.shutdownHook = b.shutdownHook;
  }

  /** Production defaults. */
  public static AppOptions defaults() {
    return DEFAULTS;
  }

  /** Starts building options. */
  public static Builder builder() {
    return new Builder();
  }

  /**
   * The configuration directory: where {@code .env} and {@code .env.local} are read from.
   *
   * @return the working directory (the empty path) unless the application gave another
   */
  public Path configDirectory() {
    return configDirectory;
  }

  /**
   * The application's defaults in code (env-files contract, section 6).
   *
   * @return key to text; empty when the application gave none
   */
  public Map<String, String> applicationDefaults() {
    return defaults;
  }

  public Map<String, String> environment() {
    return environment;
  }

  public InstantSource instantSource() {
    return instantSource;
  }

  public MonotonicClock monotonicClock() {
    return monotonicClock;
  }

  public @Nullable String version() {
    return version;
  }

  public @Nullable Exporter traceExporter() {
    return traceExporter;
  }

  public PrintStream output() {
    return output;
  }

  public boolean shutdownHook() {
    return shutdownHook;
  }

  /** Builder for {@link AppOptions}. */
  public static final class Builder {
    private Path configDirectory = Path.of("");
    private Map<String, String> defaults = new LinkedHashMap<>();
    private Map<String, String> environment = System.getenv();
    private InstantSource instantSource = InstantSource.system();
    private MonotonicClock monotonicClock = MonotonicClock.system();
    private @Nullable String version;
    private @Nullable Exporter traceExporter;
    private PrintStream output = System.out;
    private boolean shutdownHook;

    private Builder() {}

    /**
     * Gives the directory the {@code .env} files are read from (the working directory otherwise).
     *
     * @param directory the directory
     * @return this
     */
    public Builder configDirectory(Path directory) {
      this.configDirectory = Objects.requireNonNull(directory, "configDirectory");
      return this;
    }

    /**
     * Gives defaults for declared settings, the application's own or the framework's (env-files
     * contract, section 6): above the declaration's default, below every file and the environment.
     * A default is text, parsed and range-checked like a value from a file; one for a key no module
     * declares, or for a secret, fails start-up. May be called more than once; later keys win.
     *
     * @param values key to text, for example {@code Map.of("app.shutdown.drain", "20s")}
     * @return this
     */
    public Builder applicationDefaults(Map<String, String> values) {
      this.defaults.putAll(Objects.requireNonNull(values, "defaults"));
      return this;
    }

    /**
     * Gives one default for a declared setting.
     *
     * @param key the dotted key
     * @param value the text
     * @return this
     * @see #applicationDefaults(Map)
     */
    public Builder applicationDefaults(String key, String value) {
      this.defaults.put(Objects.requireNonNull(key, "key"), Objects.requireNonNull(value, "value"));
      return this;
    }

    /** Replaces the environment read by configuration (for tests). */
    public Builder environment(Map<String, String> env) {
      this.environment = new LinkedHashMap<>(Objects.requireNonNull(env, "environment"));
      return this;
    }

    /** Merges additional environment variables into the current map (for tests). */
    public Builder putEnvironment(Map<String, String> extra) {
      Map<String, String> merged = new LinkedHashMap<>(this.environment);
      merged.putAll(Objects.requireNonNull(extra, "extra"));
      this.environment = merged;
      return this;
    }

    /** Sets one environment variable in the current map (for tests). */
    public Builder putEnvironment(String key, String value) {
      Map<String, String> merged = new LinkedHashMap<>(this.environment);
      merged.put(Objects.requireNonNull(key, "key"), Objects.requireNonNull(value, "value"));
      this.environment = merged;
      return this;
    }

    public Builder instantSource(InstantSource source) {
      this.instantSource = Objects.requireNonNull(source, "instantSource");
      return this;
    }

    public Builder monotonicClock(MonotonicClock clock) {
      this.monotonicClock = Objects.requireNonNull(clock, "monotonicClock");
      return this;
    }

    public Builder version(String value) {
      this.version = Objects.requireNonNull(value, "version");
      return this;
    }

    public Builder traceExporter(Exporter exporter) {
      this.traceExporter = Objects.requireNonNull(exporter, "traceExporter");
      return this;
    }

    public Builder output(PrintStream out) {
      this.output = Objects.requireNonNull(out, "output");
      return this;
    }

    public Builder shutdownHook(boolean install) {
      this.shutdownHook = install;
      return this;
    }

    public AppOptions build() {
      return new AppOptions(this);
    }
  }
}
