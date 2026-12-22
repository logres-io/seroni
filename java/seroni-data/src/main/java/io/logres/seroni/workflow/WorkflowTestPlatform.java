package io.logres.seroni.workflow;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.InstantSource;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * Deterministic in-process stand-in for the FlowCatalyst platform when testing durable workflows.
 * Reads {@code DISPATCH_JOB} rows targeting the {@code workflows} endpoint from {@code
 * outbox_messages} and delivers every due job as the injected clock advances.
 */
public final class WorkflowTestPlatform {

  public static final String SERVICE_PRINCIPAL = "svc_workflowtest";
  private static final int MAX_DELIVERIES = 10_000;

  /** One pending dispatch job in {@code outbox_messages}. */
  public record Job(
      String id,
      String code,
      String targetUrl,
      ClientId client,
      String correlationId,
      WorkflowDelivery delivery,
      @Nullable Instant scheduledFor,
      @Nullable String messageGroup) {}

  private final Workflows workflows;
  private final InstantSource clock;
  private final Set<String> done = new HashSet<>();
  private final Map<String, Instant> notBefore = new HashMap<>();

  private WorkflowTestPlatform(Workflows workflows, InstantSource clock) {
    this.workflows = Objects.requireNonNull(workflows, "workflows");
    this.clock = Objects.requireNonNull(clock, "clock");
  }

  /** Creates a test platform attached to {@code workflows} and {@code clock}. */
  public static WorkflowTestPlatform of(Workflows workflows, InstantSource clock) {
    return new WorkflowTestPlatform(workflows, clock);
  }

  /** Lists all undelivered workflow dispatch jobs currently in {@code outbox_messages}. */
  public List<Job> jobs() throws SQLException {
    List<Job> out = new ArrayList<>();
    try (Connection conn = workflows.dataSource().getConnection();
        PreparedStatement ps =
            conn.prepareStatement(
                "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        String id = rs.getString(1);
        if (done.contains(id)) {
          continue;
        }
        JsonNode item = WorkflowJson.MAPPER.readTree(rs.getString(2));
        String target = item.path("targetUrl").asString("");
        if (!target.endsWith("/dispatch/" + Workflows.ENDPOINT_NAME)) {
          continue;
        }
        String scheduled = item.path("scheduledFor").asString("");
        Instant at = null;
        if (!scheduled.isEmpty()) {
          try {
            at = Instant.parse(scheduled);
          } catch (DateTimeParseException e) {
            throw new SQLException("outbox row " + id + ": invalid scheduledFor", e);
          }
        }
        String mg = item.path("messageGroup").asString("");
        WorkflowDelivery del = WorkflowDelivery.fromJson(item.path("payload").asString("{}"));
        out.add(
            new Job(
                id,
                item.path("code").asString(""),
                target,
                new ClientId(item.path("clientCode").asString("")),
                item.path("correlationId").asString(""),
                del,
                at,
                mg.isEmpty() ? null : mg));
      }
    }
    return out;
  }

  /** Marks all currently pending workflow jobs as dropped (simulating lost platform jobs). */
  public int dropAllPending() throws SQLException {
    List<Job> pending = jobs();
    for (Job j : pending) {
      done.add(j.id());
    }
    return pending.size();
  }

  /** Marks one job as answered, so {@link #run} does not deliver it. */
  void drop(Job job) {
    done.add(job.id());
  }

  /** Delivers every workflow job due at or before {@code clock.instant()} until quiescent. */
  public int run() throws SQLException {
    int count = 0;
    while (count < MAX_DELIVERIES) {
      Instant now = clock.instant();
      Job due = null;
      for (Job j : jobs()) {
        if (j.scheduledFor() != null && j.scheduledFor().isAfter(now)) {
          continue;
        }
        Instant nb = notBefore.get(j.id());
        if (nb != null && nb.isAfter(now)) {
          continue;
        }
        due = j;
        break;
      }
      if (due == null) {
        return count;
      }
      Context cx =
          Context.of(due.client())
              .withPrincipal(new PrincipalId(SERVICE_PRINCIPAL), PrincipalKind.SERVICE);
      if (!due.correlationId().isEmpty()) {
        cx = cx.withCorrelationId(new CorrelationId(due.correlationId()));
      }
      WorkflowDisposition out = workflows.deliver(cx, due.delivery());
      count++;
      if (out instanceof WorkflowDisposition.Retry retry) {
        notBefore.put(due.id(), now.plus(retry.in()));
      } else {
        done.add(due.id());
      }
    }
    throw new IllegalStateException(
        "WorkflowTestPlatform exceeded " + MAX_DELIVERIES + " deliveries (possible infinite loop)");
  }
}
