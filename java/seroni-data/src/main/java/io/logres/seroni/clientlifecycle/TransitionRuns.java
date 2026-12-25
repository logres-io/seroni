package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.longrun.Kind;
import io.logres.seroni.longrun.Progress;
import io.logres.seroni.longrun.ResultObject;
import io.logres.seroni.longrun.Step;
import io.logres.seroni.longrun.StepOutcome;
import io.logres.seroni.objectstore.ListOptions;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreUnsupportedException;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.Page;
import io.logres.seroni.protect.Destroyed;
import io.logres.seroni.protect.Protector;
import io.logres.seroni.usecase.Appender;
import io.logres.seroni.usecase.UseCaseResult;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;

/**
 * The long runs of the module (contract section 6): the kind {@code client-lifecycle}, whose steps
 * are the units of work of a transition in the order of the purge (section 9.4), and the kind
 * {@code client-export}, whose steps are the export hooks and then the manifest. Also the proof.
 */
final class TransitionRuns {

  /** How many rows or keys one step of the purge deletes. */
  static final int BATCH = 1000;

  /** How many result objects of long runs one step deletes through their records. */
  static final int RUN_OBJECTS = 100;

  /** The parameters of a transition's run. */
  record TransitionParams(String transition, @Nullable String offboardingId) {}

  /**
   * Where a transition's run is. {@code done} are the keys of the units done, so that a new version
   * with other hooks, whose list has other indexes, can take over in the middle; {@code unit} is how
   * many they are, for a replica of a version that kept an index only. {@code inner}, {@code counted}
   * and {@code after} belong to the unit with the key {@code at}.
   */
  record TransitionCheckpoint(
      int unit,
      List<String> done,
      @Nullable String at,
      @Nullable JsonNode inner,
      long counted,
      @Nullable String after,
      List<HookCount> hooks,
      @Nullable Instant keyDestroyedAt) {

    static final TransitionCheckpoint START = new TransitionCheckpoint(0, List.of(), null, null, 0, null, List.of(), null);

    TransitionCheckpoint {
      done = done == null ? List.of() : List.copyOf(done);
      hooks = hooks == null ? List.of() : List.copyOf(hooks);
    }

    /**
     * This checkpoint at the first unit whose key is not among those done; {@code at} is null when
     * all are. What it holds of a unit that is not this one is dropped: that one begins again.
     */
    TransitionCheckpoint takeUp(List<String> keys) {
      List<String> known = done;
      if (known.isEmpty()) {
        // written by a version that kept an index: the counts name the units done
        known = hooks.stream().map(h -> unitKey(h.point(), h.name())).toList();
      }
      String next = firstNotIn(keys, known);
      boolean same = at == null || at.equals(next);
      return new TransitionCheckpoint(known.size(), known, next, same ? inner : null, same ? counted : 0, same ? after : null, hooks, keyDestroyedAt);
    }

    /** The unit under way is done. */
    TransitionCheckpoint next(HookCount count) {
      List<HookCount> more = new ArrayList<>(hooks);
      more.add(count);
      List<String> all = new ArrayList<>(done);
      all.add(Objects.requireNonNull(at));
      return new TransitionCheckpoint(all.size(), all, null, null, 0, null, more, keyDestroyedAt);
    }

    TransitionCheckpoint withInner(@Nullable JsonNode value) {
      return new TransitionCheckpoint(unit, done, at, value, counted, after, hooks, keyDestroyedAt);
    }

    TransitionCheckpoint counting(long n, @Nullable String afterValue) {
      return new TransitionCheckpoint(unit, done, at, inner, counted + n, afterValue, hooks, keyDestroyedAt);
    }

    TransitionCheckpoint withKey(Instant value) {
      return new TransitionCheckpoint(unit, done, at, inner, counted, after, hooks, value);
    }
  }

  static String unitKey(String point, String name) {
    return point + " " + name;
  }

  private static @Nullable String firstNotIn(List<String> keys, List<String> done) {
    return keys.stream().filter(k -> !done.contains(k)).findFirst().orElse(null);
  }

  /** The result of a transition's run. */
  record TransitionResult(List<HookCount> hooks) {
    TransitionResult {
      hooks = hooks == null ? List.of() : List.copyOf(hooks);
    }
  }

  /** The parameters of an export: the offboarding it is for, or null for one asked at another time. */
  record ExportParams(@Nullable String offboardingId) {}

  /**
   * Where an export is. {@code done} are the names of the hooks done and {@code hook} is how many they
   * are; {@code inner} belongs to the hook {@code at} (see {@link TransitionCheckpoint}).
   */
  record ExportCheckpoint(int hook, List<String> done, @Nullable String at, @Nullable JsonNode inner, List<ExportFile> files) {
    static final ExportCheckpoint START = new ExportCheckpoint(0, List.of(), null, null, List.of());

    ExportCheckpoint {
      done = done == null ? List.of() : List.copyOf(done);
      files = files == null ? List.of() : List.copyOf(files);
    }

    /** This checkpoint at the first hook that is not done; {@code at} is null when all are. */
    ExportCheckpoint takeUp(List<String> names) {
      // without names it was written by a version that kept an index
      List<String> known = done.isEmpty() ? names.subList(0, Math.min(hook, names.size())) : done;
      String next = firstNotIn(names, known);
      return new ExportCheckpoint(known.size(), known, next, at == null || at.equals(next) ? inner : null, files);
    }

    ExportCheckpoint going(@Nullable JsonNode value, List<ExportFile> written) {
      return new ExportCheckpoint(hook, done, at, value, written);
    }

    /** The hook under way is done. */
    ExportCheckpoint next(List<ExportFile> written) {
      List<String> all = new ArrayList<>(done);
      all.add(Objects.requireNonNull(at));
      return new ExportCheckpoint(all.size(), all, null, null, written);
    }
  }

  /** The result of an export. */
  record ExportResult(String manifest, int files, long bytes) {}

  /**
   * The kind of a transition. It allows two active runs per client so that the last step of one can
   * start the next (a pending suspension); the registry row's run_id keeps one transition at a time.
   */
  static final Kind<TransitionParams, TransitionCheckpoint, TransitionResult> TRANSITION_KIND =
      Kind.of("client-lifecycle", TransitionParams.class, TransitionCheckpoint.class, TransitionResult.class)
          .maxActive(2)
          .timeLimit(Duration.ofHours(24));

  /** The kind of an export. */
  static final Kind<ExportParams, ExportCheckpoint, ExportResult> EXPORT_KIND =
      Kind.of("client-export", ExportParams.class, ExportCheckpoint.class, ExportResult.class)
          .maxActive(3)
          .timeLimit(Duration.ofHours(24));

  /** A framework table that holds rows per client, deleted by the purge (contract section 9.4, step 6). */
  record FrameworkTable(String name, String delete) {}

  /**
   * The framework tables the purge deletes the client's rows of. The tables kept by a retention of
   * their own (outbox_messages, fw_dispatch_once) are left to it
   * (section 9.6).
   */
  static final List<FrameworkTable> FRAMEWORK_TABLES =
      List.of(
          new FrameworkTable(
              "fw_long_runs", "DELETE FROM fw_long_runs WHERE id IN (SELECT id FROM fw_long_runs WHERE client_id = ? AND id <> ? LIMIT 1000)"),
          new FrameworkTable("fw_client_settings", "DELETE FROM fw_client_settings WHERE client_id = ? AND ? <> ''"),
          new FrameworkTable(
              "fw_feature_flag_overrides",
              "DELETE FROM fw_feature_flag_overrides WHERE ctid IN (SELECT ctid FROM fw_feature_flag_overrides WHERE client_id = ? AND ? <> '' LIMIT 1000)"),
          new FrameworkTable(
              "fw_document_links",
              "DELETE FROM fw_document_links WHERE id IN (SELECT id FROM fw_document_links WHERE client_id = ? AND ? <> '' LIMIT 1000)"),
          new FrameworkTable(
              "fw_idempotency_keys",
              "DELETE FROM fw_idempotency_keys WHERE ctid IN (SELECT ctid FROM fw_idempotency_keys WHERE client_id = ? AND ? <> '' LIMIT 1000)"));

  /** A prefix of keys the purge deletes for a client. */
  record PurgePrefix(String store, Function<ClientId, String> of) {}

  /** One piece of a transition's work, in the order of the purge. */
  sealed interface Unit {}

  record HookUnit(Hooks.Entry hook) implements Unit {}

  record KeyUnit() implements Unit {}

  record RunObjectsUnit() implements Unit {}

  record RunPrefixUnit(String store) implements Unit {}

  record TableUnit(FrameworkTable table) implements Unit {}

  record PrefixUnit(PurgePrefix prefix) implements Unit {}

  /**
   * Names a unit in a checkpoint: the point and name of its count, and for a prefix also the prefix,
   * because a store can have several.
   */
  private static String keyOf(Unit unit, ClientId client) {
    return switch (unit) {
      case HookUnit u -> unitKey(u.hook().point().label, u.hook().name());
      case KeyUnit u -> unitKey("key", "data-key");
      case RunObjectsUnit u -> unitKey("framework", "fw_long_runs:objects");
      case RunPrefixUnit u -> unitKey("objects", "long-runs:" + u.store());
      case TableUnit u -> unitKey("framework", u.table().name());
      case PrefixUnit u -> unitKey("objects", "objects:" + u.prefix().store() + " " + u.prefix().of().apply(client));
    };
  }

  private final ClientRegistry r;

  TransitionRuns(ClientRegistry registry) {
    this.r = registry;
  }

  /** The work of a transition. */
  List<Unit> unitsOf(String transition) {
    List<Unit> out = new ArrayList<>();
    switch (transition) {
      case Transitions.ONBOARD -> r.hooksAt(Hooks.Point.ONBOARD).forEach(h -> out.add(new HookUnit(h)));
      case Transitions.SUSPEND -> r.hooksAt(Hooks.Point.SUSPEND).forEach(h -> out.add(new HookUnit(h)));
      case Transitions.RESUME -> r.hooksAt(Hooks.Point.RESUME).forEach(h -> out.add(new HookUnit(h)));
      case Transitions.PURGE -> {
        r.hooksAt(Hooks.Point.BEFORE_ERASE).forEach(h -> out.add(new HookUnit(h)));
        if (r.protector() != null) {
          out.add(new KeyUnit());
        }
        r.hooksAt(Hooks.Point.PURGE).forEach(h -> out.add(new HookUnit(h)));
        out.add(new RunObjectsUnit());
        ObjectStores stores = resultStores();
        if (stores != null) {
          stores.names().stream().sorted().forEach(name -> out.add(new RunPrefixUnit(name)));
        }
        FRAMEWORK_TABLES.forEach(t -> out.add(new TableUnit(t)));
        r.prefixes().forEach(p -> out.add(new PrefixUnit(p)));
        String exportStore = r.exportStoreName();
        if (exportStore != null) {
          out.add(new PrefixUnit(new PurgePrefix(exportStore, Exports::prefix)));
        }
      }
      default -> throw new IllegalStateException("clientlifecycle: unknown transition " + transition);
    }
    return out;
  }

  /** The step function of the kind client-lifecycle: one unit of work per step, then the change of the row. */
  StepOutcome<TransitionCheckpoint, TransitionResult> transitionStep(
      Context cx, Step<TransitionParams, TransitionCheckpoint, TransitionResult> s) throws Exception {
    Connection conn = s.tx().connection();
    Client row = ClientRows.read(conn, cx.client(), false).orElse(null);
    if (row == null || !s.run().equals(row.runId())) {
      // the row moved on (a failure was recorded, or the client is new): nothing to do
      return s.done(new TransitionResult(List.of()));
    }
    List<Unit> units = unitsOf(s.params().transition());
    List<String> keys = units.stream().map(u -> keyOf(u, cx.client())).toList();
    TransitionCheckpoint cp = s.checkpointOr(TransitionCheckpoint.START).takeUp(keys);
    if (cp.at() == null) {
      return finishRun(cx, s, row, cp);
    }
    Function<TransitionCheckpoint, StepOutcome<TransitionCheckpoint, TransitionResult>> next =
        c -> s.continueWith(c, Progress.of(Math.min(c.unit(), units.size()), units.size()));
    switch (units.get(keys.indexOf(cp.at()))) {
      case HookUnit u -> {
        Hooks.Output out;
        try {
          out = u.hook().call(cx, new Hooks.Input(row, s.tx(), cp.inner(), s.run(), s.number(), null));
        } catch (Hooks.Fatal f) {
          return s.fail(Hooks.errorCode(f.code), "The client's transition could not be completed.");
        }
        return switch (out.kind()) {
          case CONTINUE -> next.apply(cp.withInner(out.checkpoint()));
          case FAIL -> s.fail(Hooks.errorCode(out.code()), out.message());
          case DONE ->
              out.count().remaining() > out.count().kept()
                  ? s.fail("PURGE_INCOMPLETE", "A purge hook left rows it did not account for as kept.")
                  : next.apply(cp.next(out.count()));
        };
      }
      case KeyUnit u -> {
        Protector protector = Objects.requireNonNull(r.protector());
        Destroyed d = protector.destroy(cx);
        return next.apply(cp.withKey(d.at()).next(HookCount.of("data-key", "key", 1)));
      }
      case RunObjectsUnit u -> {
        Deleted d = deleteRunObjects(cx, conn, s.run());
        TransitionCheckpoint c = cp.counting(d.count(), null);
        return d.more() ? next.apply(c) : next.apply(c.next(HookCount.of("fw_long_runs:objects", "framework", c.counted())));
      }
      case RunPrefixUnit u -> {
        Paged p = deleteRunPrefixPage(u.store(), cx.client(), cp.after());
        TransitionCheckpoint c = cp.counting(p.count(), p.next());
        return p.next() == null ? next.apply(c.next(HookCount.of("long-runs:" + u.store(), "objects", c.counted()))) : next.apply(c);
      }
      case TableUnit u -> {
        if (!tableExists(conn, u.table().name())) {
          return next.apply(cp.next(HookCount.of(u.table().name(), "framework", 0)));
        }
        int n;
        try (PreparedStatement ps = conn.prepareStatement(u.table().delete())) {
          ps.setString(1, cx.client().value());
          ps.setString(2, s.run());
          n = ps.executeUpdate();
        }
        TransitionCheckpoint c = cp.counting(n, null);
        return n < BATCH ? next.apply(c.next(HookCount.of(u.table().name(), "framework", c.counted()))) : next.apply(c);
      }
      case PrefixUnit u -> {
        Paged p;
        try {
          p = deletePrefixPage(u.prefix(), cx.client(), cp.after());
        } catch (Hooks.Fatal f) {
          return s.fail(f.code, "The client's transition could not be completed.");
        }
        TransitionCheckpoint c = cp.counting(p.count(), p.next());
        return p.next() == null ? next.apply(c.next(HookCount.of("objects:" + u.prefix().store(), "objects", c.counted()))) : next.apply(c);
      }
    }
  }

  private static boolean tableExists(Connection conn, String name) throws SQLException {
    try (PreparedStatement ps = conn.prepareStatement("SELECT to_regclass(?) IS NOT NULL")) {
      ps.setString(1, name);
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() && rs.getBoolean(1);
      }
    }
  }

  /** The last step of a transition's run: the change of the row, in the step's transaction. */
  private StepOutcome<TransitionCheckpoint, TransitionResult> finishRun(
      Context cx, Step<TransitionParams, TransitionCheckpoint, TransitionResult> s, Client row, TransitionCheckpoint cp)
      throws SQLException {
    UseCaseResult<ClientEvent> result =
        r.useCases()
            .run(
                r.cases().finish,
                cx,
                Command.finish(cx.client(), s.run(), s.params().transition(), cp.keyDestroyedAt(), cp.hooks(), false),
                s.tx(),
                LifecycleCases.CONFLICT_POLICY);
    switch (result) {
      case UseCaseResult.Committed<ClientEvent> c -> r.changed(cx.client(), c.event().from(), c.event().state(), "run");
      case UseCaseResult.Unchanged<ClientEvent> u -> {
        // no change of state: the run's mark is cleared without a use case
        Draft d = Draft.of(row);
        d.runId = null;
        d.updatedAt = r.now();
        if (d.failures > 0) {
          // the failure was the run's: it is over (a failure of another kind stays for an operator)
          d.failureCode = null;
          d.failureAt = null;
          d.failures = 0;
        }
        if (s.params().transition().equals(Transitions.ONBOARD) && d.onboardedAt == null) {
          d.onboardedAt = d.updatedAt; // adopted ACTIVE: its onboarding hooks have now run
        }
        if (!ClientRows.rewrite(s.tx().connection(), d.build())) {
          throw new IllegalStateException("clientlifecycle: the client's row changed while its run ended; the step is repeated");
        }
      }
      case UseCaseResult.Failed<ClientEvent> f ->
          throw new IllegalStateException("clientlifecycle: the end of a transition failed: " + f.error().code());
    }
    r.forget(cx.client());
    return s.done(new TransitionResult(cp.hooks()));
  }

  /**
   * The stores the long runs' result objects are in: the long-run module's, or the module's own when
   * the long-run module was given none.
   */
  @Nullable ObjectStores resultStores() {
    return r.runs().objectStores().orElse(r.stores());
  }

  record Deleted(long count, boolean more) {}

  record Paged(long count, @Nullable String next) {}

  /**
   * Deletes one batch of the result objects of the client's long runs found through their records,
   * whatever their keys (an object written before the key had a client segment, or under a key of
   * the application's own), and those records.
   */
  private Deleted deleteRunObjects(Context cx, Connection conn, String current) throws SQLException {
    record Obj(String id, String store, String key) {}
    List<Obj> objs = new ArrayList<>();
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT id, result_store, result_key FROM fw_long_runs WHERE client_id = ? AND id <> ? AND result_key IS NOT NULL ORDER BY id LIMIT "
                + RUN_OBJECTS)) {
      ps.setString(1, cx.client().value());
      ps.setString(2, current);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          objs.add(new Obj(rs.getString(1), rs.getString(2), rs.getString(3)));
        }
      }
    }
    if (objs.isEmpty()) {
      return new Deleted(0, false);
    }
    ObjectStores stores = resultStores();
    if (stores == null) {
      throw new IllegalStateException(
          "clientlifecycle: a long run of the client has a result object, and neither module was given the object stores"
              + " (LongRunModule.builder().objectStores(), ClientLifecycleModule.builder().objectStores())");
    }
    List<String> ids = new ArrayList<>();
    for (Obj o : objs) {
      stores.get(o.store()).delete(o.key());
      ids.add(o.id());
    }
    try (PreparedStatement ps = conn.prepareStatement("DELETE FROM fw_long_runs WHERE client_id = ? AND id = ANY(?)")) {
      Array array = conn.createArrayOf("text", ids.toArray());
      ps.setString(1, cx.client().value());
      ps.setArray(2, array);
      ps.executeUpdate();
      array.free();
    }
    return new Deleted(ids.size(), objs.size() >= RUN_OBJECTS);
  }

  /**
   * Deletes one page of the client's result objects under {@code long-runs/{client}/} in one store:
   * the objects whose records a dropped partition took. A store that cannot list has nothing found
   * this way.
   */
  private Paged deleteRunPrefixPage(String name, ClientId client, @Nullable String after) throws Hooks.Fatal {
    ObjectStores stores = Objects.requireNonNull(resultStores());
    String prefix = ResultObject.prefix(client);
    String problem = ClientRegistry.checkPrefix(prefix, client);
    if (problem != null) {
      throw new Hooks.Fatal("PURGE_PREFIX_INVALID", problem, null);
    }
    try {
      return deletePage(stores.get(name), prefix, after);
    } catch (ObjectStoreUnsupportedException e) {
      return new Paged(0, null);
    }
  }

  /** Deletes one page of the keys under a client's purge prefix. */
  Paged deletePrefixPage(PurgePrefix p, ClientId client, @Nullable String after) throws Hooks.Fatal {
    ObjectStores stores = r.stores();
    if (stores == null) {
      throw new IllegalStateException("clientlifecycle: no object stores");
    }
    String prefix = p.of().apply(client);
    String problem = ClientRegistry.checkPrefix(prefix, client);
    if (problem != null) {
      throw new Hooks.Fatal("PURGE_PREFIX_INVALID", problem, null);
    }
    return deletePage(stores.get(p.store()), prefix, after);
  }

  /** Deletes one page of the keys under the prefix; the next page's cursor, null when complete. */
  private static Paged deletePage(ObjectStore store, String prefix, @Nullable String after) {
    ListOptions options = ListOptions.under(prefix).withLimit(BATCH);
    if (after != null) {
      options = options.withAfter(after);
    }
    Page page = ObjectStoreCapabilities.list(store, options);
    for (Page.Entry e : page.entries()) {
      store.delete(e.key());
    }
    return new Paged(page.entries().size(), page.next().isEmpty() ? null : page.next());
  }

  // ---- the export ------------------------------------------------------------------------------

  /** The step function of the kind client-export: the export hooks in order, then the manifest. */
  StepOutcome<ExportCheckpoint, ExportResult> exportStep(Context cx, Step<ExportParams, ExportCheckpoint, ExportResult> s)
      throws Exception {
    ObjectStore store = r.exportStore();
    Client row = ClientRows.read(s.tx().connection(), cx.client(), false).orElse(null);
    if (row == null) {
      return s.fail("CLIENT_NOT_FOUND", "The client is not in the registry.");
    }
    String offboarding = s.params().offboardingId();
    if (offboarding != null && !offboarding.equals(row.offboardingId())) {
      return abandonExport(cx, s, store);
    }
    List<Hooks.Entry> hooks = r.hooksAt(Hooks.Point.EXPORT);
    List<String> names = hooks.stream().map(Hooks.Entry::name).toList();
    ExportCheckpoint cp = s.checkpointOr(ExportCheckpoint.START).takeUp(names);
    Progress progress = Progress.of(Math.min(cp.hook(), hooks.size()), hooks.size());
    if (cp.at() != null) {
      Hooks.Entry h = hooks.get(names.indexOf(cp.at()));
      ExportFiles files = new ExportFiles(store, cx.client(), s.run(), h.name());
      Hooks.Output out;
      try {
        out = h.call(cx, new Hooks.Input(row, s.tx(), cp.inner(), s.run(), s.number(), files));
      } catch (Hooks.Fatal f) {
        return s.fail(Hooks.errorCode(f.code), "The export could not be completed.");
      }
      List<ExportFile> merged = Exports.merge(cp.files(), files.written());
      return switch (out.kind()) {
        case CONTINUE -> s.continueWith(cp.going(out.checkpoint(), merged), progress);
        case FAIL -> s.fail(Hooks.errorCode(out.code()), out.message());
        case DONE -> s.continueWith(cp.next(merged), progress);
      };
    }
    Manifest manifest = new Manifest(cx.client().value(), s.run(), r.now(), cp.files());
    byte[] bytes = LifecycleJson.MAPPER.writeValueAsBytes(manifest);
    String key = Exports.manifestKey(cx.client(), s.run());
    store.put(key, bytes, "application/json");
    if (offboarding != null) {
      UseCaseResult<ClientEvent> result =
          r.useCases().run(r.cases().recordExport, cx, Command.recordExport(cx.client(), offboarding, s.run()), s.tx(), LifecycleCases.CONFLICT_POLICY);
      switch (result) {
        case UseCaseResult.Committed<ClientEvent> c -> r.forget(cx.client());
        case UseCaseResult.Unchanged<ClientEvent> u -> {
          Client now = ClientRows.read(s.tx().connection(), cx.client(), false).orElse(null);
          if (now == null || !offboarding.equals(now.offboardingId())) {
            return abandonExport(cx, s, store);
          }
        }
        case UseCaseResult.Failed<ClientEvent> f ->
            throw new IllegalStateException("clientlifecycle: the export could not be recorded: " + f.error().code());
      }
    }
    long total = 0;
    for (ExportFile f : cp.files()) {
      total += f.bytes();
    }
    return s.done(new ExportResult(key, cp.files().size(), total));
  }

  /**
   * Ends the export of an offboarding that was cancelled meanwhile. The clean-up of the cancellation
   * may have run already, so what this run wrote is deleted here.
   */
  private static StepOutcome<ExportCheckpoint, ExportResult> abandonExport(
      Context cx, Step<ExportParams, ExportCheckpoint, ExportResult> s, ObjectStore store) {
    String after = null;
    do {
      after = deletePage(store, Exports.prefix(cx.client()) + s.run() + "/", after).next();
    } while (after != null);
    return s.fail("OFFBOARDING_CANCELLED", "The offboarding that this export was for was cancelled.");
  }

  // ---- the proof -------------------------------------------------------------------------------

  /** The proof of a purge that ends now. */
  PurgeRecord proofOf(Client c, Command cmd, Instant now) {
    Instant noCopy = now.plus(r.settings().backupRetention());
    Instant key = c.keyDestroyedAt();
    if (key != null) {
      Instant after = key.plus(ClientRegistry.KEY_ERASURE_WAIT);
      noCopy = after.isAfter(noCopy) ? after : noCopy;
    }
    String forced = c.purgeForcedBy() != null ? c.purgeForcedBy() : c.dateConfirmedBy();
    return new PurgeRecord(
        r.ids().generate("cpg"),
        c.code().value(),
        c.platformId(),
        Objects.requireNonNullElse(c.offboardingId(), ""),
        Objects.requireNonNullElse(c.offboardingAnnouncedAt(), now),
        Objects.requireNonNullElse(c.offboardDate(), now),
        c.exportRunId(),
        c.exportedAt(),
        Objects.requireNonNullElse(cmd.run(), ""),
        Objects.requireNonNullElse(c.purgeStartedAt(), now),
        key,
        now,
        noCopy,
        cmd.hooks(),
        forced,
        null);
  }

  /** Writes a proof in the plan of the purge's last step. */
  static final Appender<PurgeRecord> PROOFS =
      (tx, p) -> {
        try (PreparedStatement ps =
            tx.connection()
                .prepareStatement(
                    "INSERT INTO fw_client_purges (id, client_id, platform_id, offboarding_id, announced_at, offboard_date,"
                        + " export_run_id, exported_at, purge_run_id, purge_started_at, key_destroyed_at, purged_at, no_copy_after,"
                        + " hooks, forced_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)")) {
          ps.setString(1, p.id());
          ps.setString(2, p.client());
          ps.setString(3, p.platformId());
          ps.setString(4, p.offboardingId());
          ClientRows.instant(ps, 5, p.announcedAt());
          ClientRows.instant(ps, 6, p.offboardDate());
          ps.setString(7, p.exportRunId());
          ClientRows.instant(ps, 8, p.exportedAt());
          ps.setString(9, p.purgeRunId());
          ClientRows.instant(ps, 10, p.purgeStartedAt());
          ClientRows.instant(ps, 11, p.keyDestroyedAt());
          ClientRows.instant(ps, 12, p.purgedAt());
          ClientRows.instant(ps, 13, p.noCopyAfter());
          ps.setString(14, LifecycleJson.MAPPER.writeValueAsString(p.hooks()));
          ps.setString(15, p.forcedBy());
          ClientRows.instant(ps, 16, p.purgedAt());
          ps.executeUpdate();
        }
      };

  static final String PROOF_COLUMNS =
      "id, client_id, platform_id, offboarding_id, announced_at, offboard_date, export_run_id, exported_at, purge_run_id,"
          + " purge_started_at, key_destroyed_at, purged_at, no_copy_after, hooks::text, forced_by, reported_at";

  private static final TypeReference<List<HookCount>> HOOK_COUNTS = new TypeReference<>() {};

  static PurgeRecord scanProof(ResultSet rs) throws SQLException {
    Instant announced = Objects.requireNonNull(ClientRows.instant(rs, 5));
    Instant date = Objects.requireNonNull(ClientRows.instant(rs, 6));
    Instant started = Objects.requireNonNull(ClientRows.instant(rs, 10));
    Instant purged = Objects.requireNonNull(ClientRows.instant(rs, 12));
    Instant noCopy = Objects.requireNonNull(ClientRows.instant(rs, 13));
    List<HookCount> hooks = LifecycleJson.MAPPER.readValue(rs.getString(14), HOOK_COUNTS);
    return new PurgeRecord(
        rs.getString(1),
        rs.getString(2),
        rs.getString(3),
        rs.getString(4),
        announced,
        date,
        rs.getString(7),
        ClientRows.instant(rs, 8),
        rs.getString(9),
        started,
        ClientRows.instant(rs, 11),
        purged,
        noCopy,
        hooks,
        rs.getString(15),
        ClientRows.instant(rs, 16));
  }
}
