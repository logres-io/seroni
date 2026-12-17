package io.logres.seroni.longrun;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * Reads the dispatch jobs of long runs from the rows of the outbox, for the two things that deliver
 * them without the platform: {@link LongRunTestPlatform} (tests) and the local driver ({@code
 * APP_ENV} local or test). In production the platform's outbox processor reads these rows and
 * nothing in a service does. The Go build's {@code go/longrun/internal/jobrows}.
 */
final class JobRows {

  private static final String SELECT_ALL =
      "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id";
  private static final String SELECT_PENDING =
      "SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 0 ORDER BY id";

  private JobRows() {}

  /**
   * One dispatch job as it lies in the outbox: the fields of the platform's batch item a delivery
   * needs.
   */
  record Row(
      String id,
      String code,
      String targetUrl,
      String clientCode,
      String correlationId,
      String payload,
      @Nullable String messageGroup,
      @Nullable Instant scheduledFor) {}

  /**
   * The dispatch jobs in the outbox whose target {@code keep} accepts, in the order they were
   * written; with {@code pendingOnly} only the rows nothing has handled yet (status 0).
   */
  static List<Row> read(DataSource dataSource, boolean pendingOnly, Predicate<String> keep) throws SQLException {
    List<Row> out = new ArrayList<>();
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(pendingOnly ? SELECT_PENDING : SELECT_ALL);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        String id = rs.getString(1);
        JsonNode item;
        try {
          item = LongRunJson.MAPPER.readTree(rs.getString(2));
        } catch (JacksonException e) {
          throw new SQLException("outbox row " + id + " is not JSON", e);
        }
        String target = item.path("targetUrl").asString("");
        if (!keep.test(target)) {
          continue;
        }
        String scheduled = item.path("scheduledFor").asString("");
        Instant at;
        try {
          at = scheduled.isEmpty() ? null : Instant.parse(scheduled);
        } catch (DateTimeParseException e) {
          throw new SQLException("outbox row " + id + ": scheduledFor", e);
        }
        String group = item.path("messageGroup").asString("");
        out.add(
            new Row(
                id,
                item.path("code").asString(""),
                target,
                item.path("clientCode").asString(""),
                item.path("correlationId").asString(""),
                item.path("payload").asString(""),
                group.isEmpty() ? null : group,
                at));
      }
    }
    return out;
  }

  /**
   * The first job that may be delivered at {@code now}: one that is not scheduled for later and that
   * {@code notBefore} (the jobs a delivery put off, and until when) does not hold back.
   */
  static @Nullable Row due(List<Row> jobs, Instant now, Map<String, Instant> notBefore) {
    for (Row j : jobs) {
      Instant scheduled = j.scheduledFor();
      if (scheduled != null && scheduled.isAfter(now)) {
        continue;
      }
      Instant held = notBefore.get(j.id());
      if (held != null && held.isAfter(now)) {
        continue;
      }
      return j;
    }
    return null;
  }
}
