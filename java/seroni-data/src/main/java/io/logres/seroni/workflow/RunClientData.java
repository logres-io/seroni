package io.logres.seroni.workflow;

import io.logres.seroni.clientlifecycle.ClientRegistry;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/** Exports and deletes one client's runs when the client leaves. */
final class RunClientData {

  private static final int BATCH_SIZE = 200;

  private RunClientData() {}

  private record LifecycleCheckpoint(@Nullable String afterId, long total) {}

  static void register(ClientRegistry registry) {
    registry.onExport(
        "workflows",
        LifecycleCheckpoint.class,
        (cx, step, files) -> {
          String after = step.checkpoint() != null && step.checkpoint().afterId() != null ? step.checkpoint().afterId() : "";
          long prevTotal = step.checkpoint() != null ? step.checkpoint().total() : 0;
          StringBuilder ndjson = new StringBuilder();
          String lastId = after;
          long count = 0;
          try (PreparedStatement ps =
              step.tx()
                  .connection()
                  .prepareStatement(
                      "SELECT id, workflow, version, state, current_state, COALESCE(started_by,''), "
                          + "correlation_id, created_at, started_at, finished_at, COALESCE(error_code,'') "
                          + "FROM fw_workflow_runs WHERE client_id = ? AND id > ? ORDER BY id ASC LIMIT ?")) {
            ps.setString(1, cx.client().value());
            ps.setString(2, after);
            ps.setInt(3, BATCH_SIZE);
            try (ResultSet rs = ps.executeQuery()) {
              while (rs.next()) {
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("id", rs.getString(1));
                row.put("workflow", rs.getString(2));
                row.put("version", rs.getInt(3));
                row.put("state", rs.getString(4));
                row.put("currentState", rs.getString(5));
                String sb = rs.getString(6);
                if (!sb.isEmpty()) {
                  row.put("startedBy", sb);
                }
                row.put("correlationId", rs.getString(7));
                row.put("createdAt", rs.getTimestamp(8).toInstant().toString());
                Instant st = RunStore.instant(rs, 9);
                if (st != null) {
                  row.put("startedAt", st.toString());
                }
                Instant fin = RunStore.instant(rs, 10);
                if (fin != null) {
                  row.put("finishedAt", fin.toString());
                }
                String ec = rs.getString(11);
                if (!ec.isEmpty()) {
                  row.put("errorCode", ec);
                }
                ndjson.append(WorkflowJson.MAPPER.writeValueAsString(row)).append('\n');
                lastId = rs.getString(1);
                count++;
              }
            }
          }
          if (count > 0) {
            String fileName = String.format("runs-%04d.ndjson", step.number());
            files.write(
                fileName,
                "application/x-ndjson",
                new ByteArrayInputStream(ndjson.toString().getBytes(StandardCharsets.UTF_8)));
          }
          long total = prevTotal + count;
          if (count == BATCH_SIZE) {
            return step.continueWith(new LifecycleCheckpoint(lastId, total));
          }
          return step.done(total);
        });

    registry.onPurge(
        "workflows",
        LifecycleCheckpoint.class,
        (cx, step) -> {
          Connection conn = step.tx().connection();
          String client = cx.client().value();
          for (String tbl :
              List.of(
                  "fw_workflow_waits",
                  "fw_workflow_unique_keys",
                  "fw_workflow_attributes",
                  "fw_workflow_resumes",
                  "fw_workflow_transitions")) {
            try (PreparedStatement ps = conn.prepareStatement("DELETE FROM " + tbl + " WHERE client_id = ?")) {
              ps.setString(1, client);
              ps.executeUpdate();
            }
          }
          long deletedRuns;
          try (PreparedStatement ps =
              conn.prepareStatement("DELETE FROM fw_workflow_runs WHERE client_id = ?")) {
            ps.setString(1, client);
            deletedRuns = ps.executeUpdate();
          }
          return step.done(deletedRuns);
        });
  }
}
