package io.logres.seroni.workflow;

import io.logres.seroni.context.ClientId;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * The SQL of the {@code fw_workflow_*} tables. Every change of a run's place in its graph names the
 * number of transitions the run was read with, and fails when the row has another by now.
 */
final class RunStore {

  private static final String RUN_COLUMNS =
      "id, client_id, workflow, version, state, current_state, COALESCE(stage,''), "
          + "started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, "
          + "deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, "
          + "input::text, data::text, output::text, pinned_flags::text, error_code, error_message, "
          + "progress_pushed_at, cancel_requested_at, cancel_requested_by, cancel_reason, purged_at ";

  static final String SELECT_RUN = "SELECT " + RUN_COLUMNS + "FROM fw_workflow_runs r ";

  private RunStore() {}

  // ---- transactions -------------------------------------------------------------------------

  /** Work in a transaction. */
  @FunctionalInterface
  interface Work<T> {
    T run(Connection conn) throws SQLException;
  }

  /** Runs {@code work} in a transaction of its own: committed when it returns, else rolled back. */
  static <T> T inTransaction(DataSource source, Work<T> work) throws SQLException {
    try (Connection conn = source.getConnection()) {
      boolean autoCommit = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        T out = work.run(conn);
        conn.commit();
        return out;
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException e) {
          t.addSuppressed(e);
        }
        throw t;
      } finally {
        conn.setAutoCommit(autoCommit);
      }
    }
  }

  /** Takes the run's lock for this transaction; false when another delivery has it. */
  static boolean tryLock(Connection conn, String run) throws SQLException {
    try (PreparedStatement ps =
            prepare(conn, "SELECT pg_try_advisory_xact_lock(hashtext(?))", "fw_wf:" + run);
        ResultSet rs = ps.executeQuery()) {
      return rs.next() && rs.getBoolean(1);
    }
  }

  /** Takes the run's lock for this transaction, and waits for the delivery that has it. */
  static void waitLock(Connection conn, String run) throws SQLException {
    try (PreparedStatement ps = prepare(conn, "SELECT pg_advisory_xact_lock(hashtext(?))", "fw_wf:" + run)) {
      ps.execute();
    }
  }

  // ---- the run ------------------------------------------------------------------------------

  /** Reads a run of {@code client}, or of any client when that is null. */
  static @Nullable RunRow load(Connection conn, String run, @Nullable String client)
      throws SQLException {
    return load(conn, run, client, "");
  }

  /** As {@link #load}, with the row locked until the transaction ends. */
  static @Nullable RunRow loadForUpdate(Connection conn, String run, @Nullable String client)
      throws SQLException {
    return load(conn, run, client, " FOR UPDATE");
  }

  private static @Nullable RunRow load(
      Connection conn, String run, @Nullable String client, String lock) throws SQLException {
    try (PreparedStatement ps =
            client == null
                ? prepare(conn, SELECT_RUN + "WHERE id = ?" + lock, run)
                : prepare(conn, SELECT_RUN + "WHERE id = ? AND client_id = ?" + lock, run, client);
        ResultSet rs = ps.executeQuery()) {
      return rs.next() ? runRow(rs) : null;
    }
  }

  static RunRow runRow(ResultSet rs) throws SQLException {
    return new RunRow(
        rs.getString(1),
        new ClientId(rs.getString(2)),
        rs.getString(3),
        rs.getInt(4),
        RunState.valueOf(rs.getString(5)),
        StateName.of(rs.getString(6)),
        rs.getString(7),
        rs.getString(8),
        rs.getString(9),
        rs.getLong(10),
        rs.getInt(11),
        rs.getInt(12),
        instant(rs, 13),
        instant(rs, 14),
        rs.getBoolean(15),
        rs.getTimestamp(16).toInstant(),
        instant(rs, 17),
        rs.getTimestamp(18).toInstant(),
        instant(rs, 19),
        rs.getString(20),
        rs.getString(21),
        rs.getString(22),
        rs.getString(23),
        rs.getString(24),
        rs.getString(25),
        instant(rs, 26),
        instant(rs, 27),
        rs.getString(28),
        rs.getString(29),
        instant(rs, 30));
  }

  static void markRunning(Connection conn, RunRow run, Instant now) throws SQLException {
    moved(
        run,
        update(
            conn,
            "UPDATE fw_workflow_runs SET state = 'RUNNING', wake_at = NULL, "
                + "started_at = COALESCE(started_at, ?), updated_at = ? "
                + "WHERE id = ? AND client_id = ? AND transitions = ?",
            now, now, run.id(), run.client().value(), run.transitions()));
  }

  static void updateDispatchSeq(Connection conn, RunRow run, long seq, Instant now)
      throws SQLException {
    update(
        conn,
        "UPDATE fw_workflow_runs SET dispatch_seq = ?, updated_at = ? WHERE id = ? AND client_id = ?",
        seq, now, run.id(), run.client().value());
  }

  /** The run enters {@code next}, at once or when it wakes. */
  static void enter(
      Connection conn,
      RunRow run,
      RunState state,
      StateName next,
      String stage,
      String data,
      long seq,
      @Nullable Instant wakeAt,
      Instant now)
      throws SQLException {
    moved(
        run,
        update(
            conn,
            "UPDATE fw_workflow_runs SET state = ?, current_state = ?, stage = NULLIF(?, ''), "
                + "data = CAST(? AS jsonb), dispatch_seq = ?, transitions = transitions + 1, "
                + "state_attempts = 0, wake_at = ?, error_code = NULL, error_step = NULL, "
                + "error_message = NULL, started_at = COALESCE(started_at, ?), updated_at = ? "
                + "WHERE id = ? AND client_id = ? AND transitions = ?",
            state.name(), next.value(), stage, data, seq, wakeAt, now, now,
            run.id(), run.client().value(), run.transitions()));
  }

  /** The run waits in the state it is in. */
  static void enterWait(
      Connection conn, RunRow run, String stage, @Nullable Instant wakeAt, long seq, Instant now)
      throws SQLException {
    moved(
        run,
        update(
            conn,
            "UPDATE fw_workflow_runs SET state = 'WAITING', stage = NULLIF(?, ''), wake_at = ?, "
                + "dispatch_seq = ?, transitions = transitions + 1, state_attempts = 0, "
                + "started_at = COALESCE(started_at, ?), updated_at = ? "
                + "WHERE id = ? AND client_id = ? AND transitions = ?",
            stage, wakeAt, seq, now, now, run.id(), run.client().value(), run.transitions()));
  }

  /** The state the run is in is tried again at {@code wakeAt}. */
  static void retryLater(
      Connection conn, RunRow run, int attempts, Instant wakeAt, long seq, Instant now)
      throws SQLException {
    moved(
        run,
        update(
            conn,
            "UPDATE fw_workflow_runs SET state = 'RETRYING', state_attempts = ?, "
                + "transitions = transitions + 1, wake_at = ?, dispatch_seq = ?, updated_at = ? "
                + "WHERE id = ? AND client_id = ? AND transitions = ?",
            attempts, wakeAt, seq, now, run.id(), run.client().value(), run.transitions()));
  }

  /** The state the run is in failed for good and {@code next} compensates for it. */
  static void compensate(
      Connection conn,
      RunRow run,
      StateName next,
      String stage,
      long seq,
      String errorCode,
      String errorMessage,
      Instant now)
      throws SQLException {
    moved(
        run,
        update(
            conn,
            "UPDATE fw_workflow_runs SET state = 'RUNNING', current_state = ?, "
                + "stage = NULLIF(?, ''), state_attempts = 0, transitions = transitions + 1, "
                + "wake_at = NULL, dispatch_seq = ?, error_code = ?, error_step = ?, "
                + "error_message = ?, updated_at = ? "
                + "WHERE id = ? AND client_id = ? AND transitions = ?",
            next.value(), stage, seq, errorCode, run.currentState().value(), errorMessage, now,
            run.id(), run.client().value(), run.transitions()));
  }

  /**
   * Ends the run and releases its unique key and its wait tokens. A run that is to be purged when it
   * is finished loses here what the application gave it: its input, data, output and flags, the
   * payload of every signal, taken or not, and the details of its ledger rows. So this comes after
   * the ledger row of the ending, and nothing may write one of them later.
   *
   * @param transitions the run's count with every row of the ending
   */
  static void end(Connection conn, RunRow run, RunEnding e, int transitions, Instant now)
      throws SQLException {
    boolean purge = run.purgeWhenFinished();
    boolean stateFailed = e.state() == RunState.FAILED && !e.bySystem();
    moved(
        run,
        update(
            conn,
            "UPDATE fw_workflow_runs SET state = ?, output = CAST(? AS jsonb), "
                + "data = CAST(? AS jsonb), input = CASE WHEN ? THEN NULL ELSE input END, "
                + "pinned_flags = CASE WHEN ? THEN NULL ELSE pinned_flags END, wake_at = NULL, "
                + "error_code = ?, error_step = ?, error_message = ?, transitions = ?, "
                + "state_attempts = ?, started_at = COALESCE(started_at, ?), finished_at = ?, "
                + "purged_at = ?, updated_at = ? WHERE id = ? AND client_id = ? AND transitions = ?",
            e.state().name(), purge ? null : e.output(), purge ? null : e.data(), purge, purge,
            e.errorCode(), stateFailed ? run.currentState().value() : null, e.errorMessage(),
            transitions, e.stateAttempts(), now, now, purge ? now : null, now,
            run.id(), run.client().value(), run.transitions()));
    update(
        conn,
        "DELETE FROM fw_workflow_waits WHERE run_id = ? AND client_id = ?",
        run.id(), run.client().value());
    update(
        conn,
        "DELETE FROM fw_workflow_unique_keys WHERE run_id = ? AND client_id = ?",
        run.id(), run.client().value());
    if (purge) {
      update(
          conn,
          "UPDATE fw_workflow_resumes SET payload = NULL WHERE run_id = ? AND client_id = ?",
          run.id(), run.client().value());
      update(
          conn,
          "UPDATE fw_workflow_transitions SET detail = NULL WHERE run_id = ? AND client_id = ?",
          run.id(), run.client().value());
    }
  }

  static void markPushed(Connection conn, RunRow run, Instant now) throws SQLException {
    update(
        conn,
        "UPDATE fw_workflow_runs SET progress_pushed_at = ? WHERE id = ? AND client_id = ?",
        now, run.id(), run.client().value());
  }

  private static void moved(RunRow run, int rows) {
    if (rows != 1) {
      throw new IllegalStateException(
          "workflow run " + run.id() + " is no longer at transition " + run.transitions());
    }
  }

  // ---- the ledger ---------------------------------------------------------------------------

  /** One row of the ledger, but for the run and its number. */
  record LedgerRow(
      StateName state,
      String kind,
      String outcome,
      @Nullable StateName next,
      @Nullable String signalToken,
      int attempts,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      @Nullable String actor,
      Instant startedAt,
      Instant finishedAt) {}

  static void insertTransition(Connection conn, RunRow run, int seq, LedgerRow row)
      throws SQLException {
    StateName next = row.next();
    update(
        conn,
        "INSERT INTO fw_workflow_transitions ("
            + "run_id, seq, client_id, state_name, state_kind, outcome, next_state, signal_token, "
            + "attempts, error_code, error_message, actor_id, started_at, finished_at, duration_ms"
            + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        run.id(), seq, run.client().value(), row.state().value(), row.kind(), row.outcome(),
        next == null ? null : next.value(), row.signalToken(), row.attempts(), row.errorCode(),
        row.errorMessage(), row.actor(), row.startedAt(), row.finishedAt(),
        Math.max(0L, Duration.between(row.startedAt(), row.finishedAt()).toMillis()));
  }

  static List<WorkflowViews.TransitionView> loadTransitions(Connection conn, RunRow run)
      throws SQLException {
    List<WorkflowViews.TransitionView> out = new ArrayList<>();
    try (PreparedStatement ps =
            prepare(
                conn,
                "SELECT seq, state_name, state_kind, outcome, next_state, signal_token, attempts, "
                    + "error_code, error_message, actor_id, started_at, finished_at, duration_ms "
                    + "FROM fw_workflow_transitions WHERE run_id = ? AND client_id = ? ORDER BY seq ASC",
                run.id(), run.client().value());
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        out.add(
            new WorkflowViews.TransitionView(
                rs.getInt(1),
                rs.getString(2),
                StateKind.valueOf(rs.getString(3)),
                rs.getString(4),
                rs.getString(5),
                rs.getString(6),
                rs.getInt(7),
                rs.getString(8),
                rs.getString(9),
                null,
                rs.getString(10),
                rs.getTimestamp(11).toInstant(),
                rs.getTimestamp(12).toInstant(),
                rs.getLong(13)));
      }
    }
    return out;
  }

  // ---- attributes ---------------------------------------------------------------------------

  static Map<String, String> loadAttributes(Connection conn, String run, String client)
      throws SQLException {
    Map<String, String> out = new LinkedHashMap<>();
    try (PreparedStatement ps =
            prepare(
                conn,
                "SELECT name, value FROM fw_workflow_attributes "
                    + "WHERE run_id = ? AND client_id = ? ORDER BY name ASC",
                run, client);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        out.put(rs.getString(1), rs.getString(2));
      }
    }
    return out;
  }

  static void upsertAttribute(
      Connection conn, String run, String client, String name, String value, Instant now)
      throws SQLException {
    update(
        conn,
        "INSERT INTO fw_workflow_attributes (run_id, name, client_id, value, updated_at) "
            + "VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id, name) "
            + "DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
        run, name, client, value, now);
  }

  // ---- waits and signals --------------------------------------------------------------------

  /** A signal stored for a run. */
  record StoredSignal(long seq, @Nullable String payloadJson, @Nullable String resumedBy) {}

  static @Nullable StoredSignal nextSignal(Connection conn, RunRow run, String token)
      throws SQLException {
    try (PreparedStatement ps =
            prepare(
                conn,
                "SELECT seq, payload::text, resumed_by FROM fw_workflow_resumes "
                    + "WHERE run_id = ? AND client_id = ? AND token = ? AND consumed_at IS NULL "
                    + "ORDER BY seq ASC LIMIT 1 FOR UPDATE",
                run.id(), run.client().value(), token);
        ResultSet rs = ps.executeQuery()) {
      return rs.next() ? new StoredSignal(rs.getLong(1), rs.getString(2), rs.getString(3)) : null;
    }
  }

  static void consumeSignal(Connection conn, RunRow run, String token, long seq, Instant now)
      throws SQLException {
    update(
        conn,
        "UPDATE fw_workflow_resumes SET consumed_at = ? WHERE run_id = ? AND token = ? AND seq = ?",
        now, run.id(), token, seq);
  }

  /** Registers one token of the wait the run enters; false when another active run owns it. */
  static boolean takeToken(
      Connection conn,
      RunRow run,
      String token,
      @Nullable Instant timeoutAt,
      WaitMeta meta,
      Instant now)
      throws SQLException {
    return update(
            conn,
            "INSERT INTO fw_workflow_waits (client_id, token, run_id, state_name, waiting, "
                + "timeout_at, assignee_role, assignee_principal, label, created_at) "
                + "VALUES (?, ?, ?, ?, true, ?, ?, ?, ?, ?) "
                + "ON CONFLICT (client_id, token) DO UPDATE SET state_name = EXCLUDED.state_name, "
                + "waiting = true, timeout_at = EXCLUDED.timeout_at, "
                + "assignee_role = EXCLUDED.assignee_role, "
                + "assignee_principal = EXCLUDED.assignee_principal, label = EXCLUDED.label "
                + "WHERE fw_workflow_waits.run_id = EXCLUDED.run_id",
            run.client().value(), token, run.id(), run.currentState().value(), timeoutAt,
            meta.assigneeRole(), meta.assigneePrincipal(), meta.label(), now)
        == 1;
  }

  /**
   * Ends a wait (a signal taken, or its timeout). By default a token belongs to its wait: every
   * token of the wait (and any row of the run still marked waiting) is released, and every other
   * unconsumed signal stored for those tokens on this run is discarded (marked consumed without
   * running a handler), so a stale or repeated decision never answers a later wait. A wait declared
   * with {@link WaitSpec#keepTokens()} keeps its tokens with the run instead (row kept, {@code
   * waiting = false}) and leaves their stored signals for its next visit; the run's end releases
   * them.
   */
  static void endWait(Connection conn, RunRow run, WaitSpec<?> wait, Instant now)
      throws SQLException {
    String client = run.client().value();
    List<String> tokens = new ArrayList<>(wait.branches().size());
    for (WaitSpec.Branch<?, ?> branch : wait.branches()) {
      tokens.add(branch.token().raw());
    }
    Array tokenArray = conn.createArrayOf("varchar", tokens.toArray());
    if (wait.keepsTokens()) {
      update(
          conn,
          "UPDATE fw_workflow_waits SET waiting = false, timeout_at = NULL, assignee_role = NULL, "
              + "assignee_principal = NULL, label = NULL "
              + "WHERE run_id = ? AND client_id = ? AND (waiting = true OR token = ANY(?))",
          run.id(), client, tokenArray);
      // A token of the wait the run did not hold yet (a branch never registered because a stored
      // signal for a claimed token was taken at once) is held from now on, unless another run has it.
      update(
          conn,
          "INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at) "
              + "SELECT ?, t, ?, false, ? FROM unnest(?::varchar[]) AS t "
              + "ON CONFLICT (client_id, token) DO NOTHING",
          client, run.id(), now, tokenArray);
      return;
    }
    Set<String> released = new LinkedHashSet<>(tokens);
    try (PreparedStatement ps =
            prepare(
                conn,
                "DELETE FROM fw_workflow_waits WHERE run_id = ? AND client_id = ? "
                    + "AND (waiting = true OR token = ANY(?)) RETURNING token",
                run.id(), client, tokenArray);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        released.add(rs.getString(1));
      }
    }
    update(
        conn,
        "UPDATE fw_workflow_resumes SET consumed_at = ? "
            + "WHERE run_id = ? AND client_id = ? AND token = ANY(?) AND consumed_at IS NULL",
        now, run.id(), client, conn.createArrayOf("varchar", released.toArray()));
  }

  static List<WorkflowViews.WaitView> loadWaits(Connection conn, RunRow run) throws SQLException {
    List<WorkflowViews.WaitView> out = new ArrayList<>();
    try (PreparedStatement ps =
            prepare(
                conn,
                "SELECT token, state_name, waiting, timeout_at, assignee_role, assignee_principal, "
                    + "label, created_at FROM fw_workflow_waits "
                    + "WHERE run_id = ? AND client_id = ? ORDER BY created_at ASC",
                run.id(), run.client().value());
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        out.add(
            new WorkflowViews.WaitView(
                rs.getString(1),
                rs.getString(2),
                rs.getBoolean(3),
                instant(rs, 4),
                rs.getString(5),
                rs.getString(6),
                rs.getString(7),
                rs.getTimestamp(8).toInstant()));
      }
    }
    return out;
  }

  // ---- JDBC ---------------------------------------------------------------------------------

  static int update(Connection conn, String sql, @Nullable Object... args) throws SQLException {
    try (PreparedStatement ps = prepare(conn, sql, args)) {
      return ps.executeUpdate();
    }
  }

  /** A statement with its parameters bound; an {@link Instant} goes as a timestamp. */
  static PreparedStatement prepare(Connection conn, String sql, @Nullable Object... args)
      throws SQLException {
    PreparedStatement ps = conn.prepareStatement(sql);
    try {
      for (int i = 0; i < args.length; i++) {
        Object arg = args[i];
        ps.setObject(i + 1, arg instanceof Instant at ? Timestamp.from(at) : arg);
      }
      return ps;
    } catch (Throwable t) {
      try {
        ps.close();
      } catch (SQLException e) {
        t.addSuppressed(e);
      }
      throw t;
    }
  }

  static @Nullable Instant instant(ResultSet rs, int column) throws SQLException {
    Timestamp ts = rs.getTimestamp(column);
    return ts == null ? null : ts.toInstant();
  }
}
