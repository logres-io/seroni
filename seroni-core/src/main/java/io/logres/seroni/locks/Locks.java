package io.logres.seroni.locks;

import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.MonotonicClock;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/** The registry of named lock stores. */
public final class Locks {

  /** The module id. */
  public static final String ID = "locks";

  private static final Pattern NAME = Pattern.compile("[a-z][a-z0-9-]*");

  private final Map<String, LockStore> stores;
  private final @Nullable String defaultName;

  Locks(Map<String, LockStore> stores, @Nullable String defaultName) {
    this.stores = Collections.unmodifiableMap(new LinkedHashMap<>(stores));
    this.defaultName = defaultName;
  }

  /** Declares the {@code locks} component on an application. */
  public static void declare(App app) {
    app.module(ID).claimComponent("locks");
  }

  /** Creates an in-process memory {@link LockStore} using the boot monotonic clock. */
  public static LockStore memory(Boot boot) {
    MonotonicClock clock = boot.monotonicClock();
    return new LockStore(new MemoryLockDriver(clock::nanos), clock);
  }

  /** Creates a {@link Locks} registry with a single default store named {@code default}. */
  public static Locks of(LockStore store) {
    return builder().store("default", store).build();
  }

  /** Starts a linear builder for {@link Locks}. */
  public static Builder builder() {
    return new Builder();
  }

  /** Linear builder for {@link Locks}. */
  public static final class Builder {
    private final Map<String, LockStore> stores = new LinkedHashMap<>();
    private @Nullable String defaultStore;

    private Builder() {}

    public Builder store(String name, LockStore store) {
      if (!NAME.matcher(name).matches()) {
        throw new IllegalArgumentException(
            "lock store name must match [a-z][a-z0-9-]*, was '" + name + "'");
      }
      if (stores.putIfAbsent(name, store) != null) {
        throw new IllegalArgumentException("lock store '" + name + "' is already given");
      }
      return this;
    }

    public Builder defaultStore(String name) {
      this.defaultStore = name;
      return this;
    }

    public Locks build() {
      String chosen = defaultStore;
      String names = stores.isEmpty() ? "(none)" : String.join(", ", stores.keySet());
      if (chosen != null && !stores.containsKey(chosen)) {
        throw new IllegalArgumentException(
            "defaultStore '" + chosen + "' is not a store; stores: " + names);
      }
      if (chosen == null && stores.size() == 1) {
        chosen = stores.keySet().iterator().next();
      }
      if (chosen == null && stores.size() > 1) {
        throw new IllegalArgumentException(
            "several lock stores (" + names + "): name the default with defaultStore");
      }
      return new Locks(stores, chosen);
    }
  }

  /**
   * Returns the named store.
   *
   * @param name the store name
   * @return the store
   * @throws IllegalArgumentException naming the known stores when there is no such store
   */
  public LockStore get(String name) {
    LockStore store = stores.get(name);
    if (store == null) {
      throw new IllegalArgumentException(
          "no LockStore instance named '"
              + name
              + "'; known instances: "
              + (stores.isEmpty() ? "(none)" : String.join(", ", stores.keySet())));
    }
    return store;
  }

  /**
   * The default store.
   *
   * @return the store named by {@code LocksModule.Builder.defaultStore}, or the only one
   * @throws IllegalStateException when no store is given
   */
  public LockStore defaultInstance() {
    String name = defaultName;
    if (name == null) {
      throw new IllegalStateException("no LockStore instance is configured");
    }
    return get(name);
  }

  /**
   * The store names.
   *
   * @return names in the order they were given
   */
  public Set<String> names() {
    return stores.keySet();
  }
}
