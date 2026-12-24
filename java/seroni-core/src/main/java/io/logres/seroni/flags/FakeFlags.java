package io.logres.seroni.flags;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.flags.FlagModel.ClientOverride;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.FlagModel.FlagSnapshot;
import io.logres.seroni.flags.FlagModel.FlagState;
import io.logres.seroni.flags.FlagModel.ManagedFlag;
import io.logres.seroni.flags.FlagModel.Rule;
import io.logres.seroni.flags.FlagModel.UpdateFlagInput;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.locks.ReentrantReadWriteLock;
import java.util.function.BooleanSupplier;
import org.jspecify.annotations.Nullable;

/** In-memory feature flag driver implementing both {@link SnapshotSource} and {@link FlagManager}. */
public final class FakeFlags implements SnapshotSource, FlagManager {

  private final ReentrantReadWriteLock lock = new ReentrantReadWriteLock();
  private final InstantSource clock;
  private final Map<String, ManagedFlag> flags = new LinkedHashMap<>();
  private final CopyOnWriteArrayList<Runnable> watchers = new CopyOnWriteArrayList<>();
  private long revision = 1;

  public FakeFlags() {
    this(InstantSource.system());
  }

  public FakeFlags(InstantSource clock) {
    this.clock = clock;
  }

  @Override
  public Optional<FlagSnapshot> load(@Nullable String sinceRevision) {
    lock.readLock().lock();
    try {
      String revStr = Long.toString(revision);
      if (sinceRevision != null && !sinceRevision.isEmpty() && sinceRevision.equals(revStr)) {
        return Optional.empty();
      }
      List<FlagState> states =
          flags.values().stream()
              .sorted(Comparator.comparing(m -> m.definition().key()))
              .map(ManagedFlag::state)
              .toList();
      return Optional.of(new FlagSnapshot(null, revStr, states));
    } finally {
      lock.readLock().unlock();
    }
  }

  @Override
  public boolean watch(BooleanSupplier running, Runnable onChange) {
    watchers.add(onChange);
    try {
      while (running.getAsBoolean()) {
        try {
          Thread.sleep(50);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          return true;
        }
      }
      return true;
    } finally {
      watchers.remove(onChange);
    }
  }

  @Override
  public void syncDefinitions(List<FlagDefinition> definitions) {
    lock.writeLock().lock();
    try {
      Instant now = clock.instant();
      Set<String> seen = new HashSet<>();
      for (FlagDefinition d : definitions) {
        seen.add(d.key());
        ManagedFlag existing = flags.get(d.key());
        if (existing == null) {
          FlagState st = new FlagState(d.key(), d.valueType(), false, null, d.key(), List.of(), Map.of());
          flags.put(d.key(), new ManagedFlag(d, true, st, 1, now));
        } else {
          FlagState st =
              new FlagState(
                  d.key(),
                  d.valueType(),
                  existing.state().killed(),
                  existing.state().defaultValue(),
                  existing.state().salt(),
                  existing.state().rules(),
                  existing.state().clientOverrides());
          flags.put(d.key(), new ManagedFlag(d, true, st, existing.version(), now));
        }
      }
      for (String k : List.copyOf(flags.keySet())) {
        if (!seen.contains(k)) {
          ManagedFlag mf = flags.get(k);
          if (mf != null && mf.inCode()) {
            flags.put(k, new ManagedFlag(mf.definition(), false, mf.state(), mf.version(), now));
          }
        }
      }
      bumpAndNotify();
    } finally {
      lock.writeLock().unlock();
    }
  }

  @Override
  public List<ManagedFlag> listFlags() {
    lock.readLock().lock();
    try {
      return flags.values().stream()
          .sorted(Comparator.comparing(m -> m.definition().key()))
          .toList();
    } finally {
      lock.readLock().unlock();
    }
  }

  @Override
  public ManagedFlag getFlag(String key) {
    lock.readLock().lock();
    try {
      ManagedFlag mf = flags.get(key);
      if (mf == null) {
        throw FlagException.notFound(key);
      }
      return mf;
    } finally {
      lock.readLock().unlock();
    }
  }

  @Override
  public ManagedFlag updateFlag(Context context, String key, UpdateFlagInput in) {
    lock.writeLock().lock();
    try {
      ManagedFlag mf = flags.get(key);
      if (mf == null) {
        throw FlagException.notFound(key);
      }
      if (in.setDefault() && !mf.definition().validateValue(in.defaultValue())) {
        throw FlagException.validation("invalid default value for '" + key + "'");
      }
      if (in.setRules()) {
        for (Rule r : in.rules()) {
          r.validate(mf.definition());
        }
      }
      FlagState old = mf.state();
      boolean killed = in.killed() != null ? in.killed() : old.killed();
      @Nullable Object defVal = in.clearDefault() ? null : (in.setDefault() ? in.defaultValue() : old.defaultValue());
      List<Rule> rules = in.setRules() ? in.rules() : old.rules();
      FlagState nextState =
          new FlagState(old.key(), old.valueType(), killed, defVal, old.salt(), rules, old.clientOverrides());
      ManagedFlag next = new ManagedFlag(mf.definition(), mf.inCode(), nextState, mf.version() + 1, clock.instant());
      flags.put(key, next);
      bumpAndNotify();
      return next;
    } finally {
      lock.writeLock().unlock();
    }
  }

  @Override
  public ManagedFlag setClientOverride(Context context, String key, String clientId, ClientOverrideInput in) {
    if (clientId.isBlank()) {
      throw FlagException.validation("clientId is required");
    }
    lock.writeLock().lock();
    try {
      ManagedFlag mf = flags.get(key);
      if (mf == null) {
        throw FlagException.notFound(key);
      }
      if (in.setValue() && !mf.definition().validateValue(in.value())) {
        throw FlagException.validation("invalid override value for '" + key + "'");
      }
      if (in.setSubRules()) {
        for (Rule r : in.subRules()) {
          r.validate(mf.definition());
        }
      }
      Map<String, ClientOverride> overrides = new LinkedHashMap<>(mf.state().clientOverrides());
      ClientOverride prev = overrides.get(clientId);
      if (in.asClient()) {
        FlagManager.requireClientMayChange(mf.definition(), prev);
      }
      @Nullable String alias = in.clientIdentifier() != null ? in.clientIdentifier() : (prev == null ? null : prev.clientIdentifier());
      boolean locked = in.locked() != null ? in.locked() : (prev != null && prev.locked());
      @Nullable Object val = in.clearValue() ? null : (in.setValue() ? in.value() : (prev == null ? null : prev.value()));
      List<Rule> subRules = in.setSubRules() ? in.subRules() : (prev == null ? List.of() : prev.subRules());
      overrides.put(clientId, new ClientOverride(alias, locked, val, subRules));

      FlagState old = mf.state();
      FlagState nextState =
          new FlagState(old.key(), old.valueType(), old.killed(), old.defaultValue(), old.salt(), old.rules(), overrides);
      ManagedFlag next = new ManagedFlag(mf.definition(), mf.inCode(), nextState, mf.version() + 1, clock.instant());
      flags.put(key, next);
      bumpAndNotify();
      return next;
    } finally {
      lock.writeLock().unlock();
    }
  }

  @Override
  public ManagedFlag deleteClientOverride(Context context, String key, String clientId, boolean asClient) {
    lock.writeLock().lock();
    try {
      ManagedFlag mf = flags.get(key);
      if (mf == null) {
        throw FlagException.notFound(key);
      }
      Map<String, ClientOverride> overrides = new LinkedHashMap<>(mf.state().clientOverrides());
      if (asClient) {
        FlagManager.requireClientMayChange(mf.definition(), overrides.get(clientId));
      }
      overrides.remove(clientId);
      FlagState old = mf.state();
      FlagState nextState =
          new FlagState(old.key(), old.valueType(), old.killed(), old.defaultValue(), old.salt(), old.rules(), overrides);
      ManagedFlag next = new ManagedFlag(mf.definition(), mf.inCode(), nextState, mf.version() + 1, clock.instant());
      flags.put(key, next);
      bumpAndNotify();
      return next;
    } finally {
      lock.writeLock().unlock();
    }
  }

  @Override
  public void deleteOrphan(Context context, String key) {
    lock.writeLock().lock();
    try {
      ManagedFlag mf = flags.get(key);
      if (mf == null) {
        throw FlagException.notFound(key);
      }
      if (mf.inCode()) {
        throw FlagException.validation("cannot delete flag '" + key + "' still declared in code");
      }
      flags.remove(key);
      bumpAndNotify();
    } finally {
      lock.writeLock().unlock();
    }
  }

  /** Test helper: sets the global default of a bool flag. */
  public void setBool(BoolFlag flag, boolean value) {
    lock.writeLock().lock();
    try {
      ManagedFlag mf = ensureLocked(flag.definition());
      FlagState old = mf.state();
      FlagState next = new FlagState(old.key(), old.valueType(), false, value, old.salt(), old.rules(), old.clientOverrides());
      flags.put(flag.key(), new ManagedFlag(mf.definition(), true, next, mf.version() + 1, clock.instant()));
      bumpAndNotify();
    } finally {
      lock.writeLock().unlock();
    }
  }

  /** Test helper: sets a client override of a bool flag. */
  public void setBoolForClient(BoolFlag flag, ClientId client, boolean value) {
    lock.writeLock().lock();
    try {
      ManagedFlag mf = ensureLocked(flag.definition());
      Map<String, ClientOverride> overrides = new LinkedHashMap<>(mf.state().clientOverrides());
      ClientOverride prev = overrides.get(client.value());
      overrides.put(client.value(), new ClientOverride(null, prev != null && prev.locked(), value, prev == null ? List.of() : prev.subRules()));
      FlagState old = mf.state();
      FlagState next = new FlagState(old.key(), old.valueType(), old.killed(), old.defaultValue(), old.salt(), old.rules(), overrides);
      flags.put(flag.key(), new ManagedFlag(mf.definition(), true, next, mf.version() + 1, clock.instant()));
      bumpAndNotify();
    } finally {
      lock.writeLock().unlock();
    }
  }

  /** Test helper: sets the global default of an enum flag by wire name. */
  public void setEnum(FlagDefinition def, String value) {
    lock.writeLock().lock();
    try {
      ManagedFlag mf = ensureLocked(def);
      FlagState old = mf.state();
      FlagState next = new FlagState(old.key(), old.valueType(), false, value, old.salt(), old.rules(), old.clientOverrides());
      flags.put(def.key(), new ManagedFlag(mf.definition(), true, next, mf.version() + 1, clock.instant()));
      bumpAndNotify();
    } finally {
      lock.writeLock().unlock();
    }
  }

  /** Test helper: toggles the master kill switch on key. */
  public void kill(String key, boolean killed) {
    lock.writeLock().lock();
    try {
      ManagedFlag mf = flags.get(key);
      if (mf != null) {
        FlagState old = mf.state();
        FlagState next = new FlagState(old.key(), old.valueType(), killed, old.defaultValue(), old.salt(), old.rules(), old.clientOverrides());
        flags.put(key, new ManagedFlag(mf.definition(), mf.inCode(), next, mf.version() + 1, clock.instant()));
        bumpAndNotify();
      }
    } finally {
      lock.writeLock().unlock();
    }
  }

  private ManagedFlag ensureLocked(FlagDefinition def) {
    ManagedFlag existing = flags.get(def.key());
    if (existing != null) {
      return existing;
    }
    FlagState st = new FlagState(def.key(), def.valueType(), false, null, def.key(), List.of(), Map.of());
    ManagedFlag created = new ManagedFlag(def, true, st, 1, clock.instant());
    flags.put(def.key(), created);
    return created;
  }

  private void bumpAndNotify() {
    revision++;
    List<Runnable> copy = new ArrayList<>(watchers);
    for (Runnable r : copy) {
      r.run();
    }
  }
}
