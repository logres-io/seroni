package io.logres.seroni.workflow;

import io.logres.seroni.clientlifecycle.ClientRegistry;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/** Exports and deletes one client's runs when the client leaves. */
final class RunClientData {

  static final int BATCH_SIZE = 200;

  /** The tables of the module with the column of the run, the runs last: a run is found again until everything of it is gone. */
  private static final List<Map.Entry<String, String>> TABLES =
      List.of(
          Map.entry("fw_workflow_waits", "run_id"),
          Map.entry("fw_workflow_unique_keys", "run_id"),
          Map.entry("fw_workflow_attributes", "run_id"),
          Map.entry("fw_workflow_resumes", "run_id"),
          Map.entry("fw_workflow_transitions", "run_id"),
          Map.entry("fw_workflow_runs", "id"));

  private RunClientData() {}

  record LifecycleCheckpoint(@Nullable String afterId, long total) {
    static final LifecycleCheckpoint START = new LifecycleCheckpoint(null, 0);
  }

  /** What a step did: how many runs, and whether there are more; {@code last} is the last run's id. */
  record Page(long count, boolean more, @Nullable String last) {}

  /** Writes the lines of a file; {@code name} is {@code runs} or {@code transitions}. */
  @FunctionalInterface
  interface Lines {
    void write(String name, String ndjson) throws IOException;
  }

  static void register(ClientRegistry registry) {
    registry.onExport(
        "workflows",
        LifecycleCheckpoint.class,
        (cx, step, files) -> {
          LifecycleCheckpoint at = step.checkpointOr(LifecycleCheckpoint.START);
          Page page =
              exportPage(
                  step.tx().connection(),
                  cx.client().value(),
                  Objects.requireNonNullElse(at.afterId(), ""),
                  (name, ndjson) ->
                      files.write(
                          String.format("%s-%04d.ndjson", name, step.number()),
                          "application/x-ndjson",
                          new ByteArrayInputStream(ndjson.getBytes(StandardCharsets.UTF_8))));
          long total = at.total() + page.count();
          return page.more() ? step.continueWith(new LifecycleCheckpoint(page.last(), total)) : step.done(total);
        });

    registry.onPurge(
        "workflows",
        LifecycleCheckpoint.class,
        (cx, step) -> {
          Connection conn = step.tx().connection();
          Page page = purgePage(conn, cx.client().value());
          long total = step.checkpointOr(LifecycleCheckpoint.START).total() + page.count();
          if (page.more()) {
            return step.continueWith(new LifecycleCheckpoint(null, total));
          }
          return step.done(total).remaining(count(conn, cx.client().value()));
        });
  }

  /**
   * One page of runs and their transitions, a file of each: never the input, data, output or an
   * error's text.
   */
  static Page exportPage(Connection conn, String client, String after, Lines out) throws SQLException, IOException {
    List<String> ids = new ArrayList<>();
    StringBuilder runs = new StringBuilder();
    try (PreparedStatement ps =
        RunStore.prepare(
            conn,
            "SELECT id, workflow, version, state, current_state, started_by, correlation_id, created_at, started_at, "
                + "finished_at, error_code FROM fw_workflow_runs WHERE client_id = ? AND id > ? ORDER BY id LIMIT "
                + BATCH_SIZE,
            client,
            after)) {
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          Map<String, Object> row = new LinkedHashMap<>();
          row.put("id", rs.getString(1));
          row.put("workflow", rs.getString(2));
          row.put("version", rs.getInt(3));
          row.put("state", rs.getString(4));
          row.put("currentState", rs.getString(5));
          put(row, "startedBy", rs.getString(6));
          row.put("correlationId", rs.getString(7));
          put(row, "createdAt", RunStore.instant(rs, 8));
          put(row, "startedAt", RunStore.instant(rs, 9));
          put(row, "finishedAt", RunStore.instant(rs, 10));
          put(row, "errorCode", rs.getString(11));
          runs.append(WorkflowJson.MAPPER.writeValueAsString(row)).append('\n');
          ids.add(rs.getString(1));
        }
      }
    }
    if (ids.isEmpty()) {
      return new Page(0, false, null);
    }
    StringBuilder transitions = new StringBuilder();
    Array list = conn.createArrayOf("text", ids.toArray());
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT run_id, seq, state_name, state_kind, outcome, next_state, signal_token, attempts, error_code, "
                + "actor_id, started_at, finished_at, duration_ms FROM fw_workflow_transitions "
                + "WHERE client_id = ? AND run_id = ANY(?) ORDER BY run_id, seq")) {
      ps.setString(1, client);
      ps.setArray(2, list);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          Map<String, Object> row = new LinkedHashMap<>();
          row.put("runId", rs.getString(1));
          row.put("seq", rs.getInt(2));
          row.put("stateName", rs.getString(3));
          row.put("stateKind", rs.getString(4));
          row.put("outcome", rs.getString(5));
          put(row, "nextState", rs.getString(6));
          put(row, "signalToken", rs.getString(7));
          row.put("attempts", rs.getInt(8));
          put(row, "errorCode", rs.getString(9));
          put(row, "actorId", rs.getString(10));
          put(row, "startedAt", RunStore.instant(rs, 11));
          put(row, "finishedAt", RunStore.instant(rs, 12));
          row.put("durationMs", rs.getLong(13));
          transitions.append(WorkflowJson.MAPPER.writeValueAsString(row)).append('\n');
        }
      }
    } finally {
      list.free();
    }
    out.write("runs", runs.toString());
    if (!transitions.isEmpty()) {
      out.write("transitions", transitions.toString());
    }
    return new Page(ids.size(), ids.size() == BATCH_SIZE, ids.getLast());
  }

  private static void put(Map<String, Object> row, String name, @Nullable Object value) {
    if (value != null && !value.toString().isEmpty()) {
      row.put(name, value.toString());
    }
  }

  /**
   * Deletes one page of the client's runs with everything of theirs. Taking the lock of each active
   * run first waits for a delivery that is running it and turns away the next one, which then finds
   * no run: deleting an active run is what cancels it. The last step sweeps all six tables.
   */
  static Page purgePage(Connection conn, String client) throws SQLException {
    List<String> ids = new ArrayList<>();
    List<String> active = new ArrayList<>();
    try (PreparedStatement ps =
            RunStore.prepare(
                conn,
                "SELECT id, state IN ('COMPLETED', 'FAILED', 'CANCELLED') FROM fw_workflow_runs WHERE client_id = ? "
                    + "ORDER BY id LIMIT "
                    + BATCH_SIZE,
                client);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        ids.add(rs.getString(1));
        if (!rs.getBoolean(2)) {
          active.add(rs.getString(1));
        }
      }
    }
    for (String run : active) {
      RunStore.waitLock(conn, run);
    }
    boolean more = ids.size() == BATCH_SIZE;
    long deleted = 0;
    Array list = conn.createArrayOf("text", ids.toArray());
    try {
      for (Map.Entry<String, String> table : TABLES) {
        String sql = "DELETE FROM " + table.getKey() + " WHERE client_id = ?" + (more ? " AND " + table.getValue() + " = ANY(?)" : "");
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
          ps.setString(1, client);
          if (more) {
            ps.setArray(2, list);
          }
          deleted = ps.executeUpdate();
        }
      }
    } finally {
      list.free();
    }
    return new Page(deleted, more, null);
  }

  private static long count(Connection conn, String client) throws SQLException {
    try (PreparedStatement ps = RunStore.prepare(conn, "SELECT count(*) FROM fw_workflow_runs WHERE client_id = ?", client);
        ResultSet rs = ps.executeQuery()) {
      return rs.next() ? rs.getLong(1) : 0;
    }
  }
}
