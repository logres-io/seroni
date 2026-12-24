package io.logres.seroni.core;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.HashSet;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The named instances of one capability, named in code (env-files contract, section 7) and built
 * with one {@link BootInstanceFactory}. An instance's settings are ordinary declared settings
 * ({@code database.instances.main.url}); the first name is the default.
 *
 * <p>Capability registries ({@code Databases}, {@code RedisConnections}) wrap one of these.
 *
 * @param <T> the capability type
 */
public final class Instances<T> implements AutoCloseable {

  private static final Logger LOG = LoggerFactory.getLogger(Instances.class);

  private static final Pattern NAME = Pattern.compile("[a-z][a-z0-9_-]*");

  private final String capabilityName;
  private final Map<String, T> byName;
  private final @Nullable String defaultName;

  private Instances(String capabilityName, Map<String, T> byName, @Nullable String defaultName) {
    this.capabilityName = capabilityName;
    this.byName = Collections.unmodifiableMap(byName);
    this.defaultName = defaultName;
  }

  /**
   * Checks the names an application gives for a capability's instances.
   *
   * @param capability the capability, for the message
   * @param names the names in code, the first being the default; none gives {@code main}
   * @return the names, never empty
   * @throws IllegalArgumentException for a name that is not lowercase letters, digits, {@code -}
   *     and {@code _} starting with a letter, or one given twice
   */
  public static List<String> names(String capability, String... names) {
    List<String> out = new ArrayList<>(names.length == 0 ? List.of("main") : List.of(names));
    Set<String> seen = new HashSet<>();
    for (String name : out) {
      if (!NAME.matcher(name).matches()) {
        throw new IllegalArgumentException(
            capability + " instance name '" + name + "' must match [a-z][a-z0-9_-]*");
      }
      if (!seen.add(name)) {
        throw new IllegalArgumentException(capability + " instance '" + name + "' is named twice");
      }
    }
    return List.copyOf(out);
  }

  /** Factory for one named instance when building linearly from a {@link Boot}. */
  @FunctionalInterface
  public interface BootInstanceFactory<T> {
    T create(String name, Map<String, T> builtSoFar) throws Exception;
  }

  /**
   * Builds every named instance with one factory, the first name being the default. A factory
   * failure is a start-up problem; instances already built are closed when any problem is found.
   *
   * @param <T> the capability type
   * @param capability the capability
   * @param module the module id, for problems
   * @param names the instance names, in order
   * @param factory builds one instance
   * @return the instances
   * @throws StartupException listing every problem found
   */
  public static <T> Instances<T> build(
      Class<T> capability, String module, List<String> names, BootInstanceFactory<T> factory) {
    List<Problem> problems = new ArrayList<>();
    Map<String, T> built = new LinkedHashMap<>();
    for (String name : names) {
      T instance;
      try {
        instance = factory.create(name, Collections.unmodifiableMap(new LinkedHashMap<>(built)));
      } catch (StartupException e) {
        problems.addAll(e.problems());
        continue;
      } catch (Exception e) {
        problems.add(new Problem(module, module + ".instances." + name, null, "failed: " + chain(e), e));
        continue;
      }
      built.put(name, instance);
    }
    if (!problems.isEmpty()) {
      closeAll(built.values());
      throw new StartupException(problems);
    }
    return new Instances<>(capability.getSimpleName(), built, names.isEmpty() ? null : names.get(0));
  }

  /**
   * Returns the named instance.
   *
   * @param name the instance name
   * @return the instance
   * @throws IllegalArgumentException naming the known instances when there is no such instance
   */
  public T get(String name) {
    T instance = byName.get(name);
    if (instance == null) {
      throw new IllegalArgumentException(
          "no "
              + capabilityName
              + " instance named '"
              + name
              + "'; known instances: "
              + (byName.isEmpty() ? "(none)" : String.join(", ", byName.keySet())));
    }
    return instance;
  }

  /**
   * The default instance.
   *
   * @return the first instance named in code
   * @throws IllegalStateException when no instance is configured
   */
  public T defaultInstance() {
    if (defaultName == null) {
      throw new IllegalStateException("no " + capabilityName + " instance is configured");
    }
    return get(defaultName);
  }

  /**
   * The default instance's name.
   *
   * @return the name, or empty when no instance is configured
   */
  public Optional<String> defaultName() {
    return Optional.ofNullable(defaultName);
  }

  /**
   * The configured instance names.
   *
   * @return names in configuration order
   */
  public Set<String> names() {
    return byName.keySet();
  }

  /**
   * All instances.
   *
   * @return a read-only map in configuration order
   */
  public Map<String, T> all() {
    return byName;
  }

  /** Closes every instance that is {@link AutoCloseable}, in reverse order; failures are logged. */
  @Override
  public void close() {
    closeAll(byName.values());
  }

  private static void closeAll(Iterable<?> instances) {
    List<Object> list = new ArrayList<>();
    for (Object o : instances) {
      list.add(o);
    }
    Collections.reverse(list);
    for (Object o : list) {
      if (o instanceof AutoCloseable c) {
        try {
          c.close();
        } catch (Exception e) {
          LOG.warn("failed to close {}", o.getClass().getSimpleName(), e);
        }
      }
    }
  }

  /** The exception and its causes, each as "Type: first line of message", joined by " <- ". */
  private static String chain(Throwable t) {
    StringBuilder sb = new StringBuilder();
    Throwable cur = t;
    for (int depth = 0; cur != null && depth < 4; depth++) {
      if (depth > 0) {
        sb.append(" <- ");
      }
      String m = cur.getMessage();
      String first = m == null ? "" : m.lines().findFirst().orElse("");
      sb.append(cur.getClass().getSimpleName());
      if (!first.isEmpty()) {
        sb.append(": ").append(first);
      }
      cur = cur.getCause() == cur ? null : cur.getCause();
    }
    return sb.toString();
  }
}
