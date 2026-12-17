package io.logres.seroni.metering;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.core.Ids;
import io.logres.seroni.metrics.Metrics;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * {@code conformance/outbox/outbox-usage.json} is the platform's Go SDK's pinned USAGE rows, copied
 * as they are (metering contract section 4). The framework writes the payload byte for byte. Its
 * record always takes the client, the correlation id and the instant from the context and the clock,
 * and generates the id, so the vector's cases that set a writer's client apart from the record's, no
 * instant, no correlation id or an id of the caller's choosing have no way in: they are skipped, with
 * the reason, as in Go.
 */
class UsageVectorTest {

  static final InstantSource CLOCK = InstantSource.fixed(Instant.parse("2026-12-04T10:15:30Z"));

  static String text(JsonNode node, String field) {
    JsonNode v = node.get(field);
    return v == null || v.isNull() ? "" : v.asString();
  }

  @Test
  void usagePayloadsAreThePlatformSdks() {
    JsonNode cases = JsonVectors.read("outbox/outbox-usage.json").get("cases");
    assertThat(cases.size()).isPositive();
    for (JsonNode c : cases) {
      JsonNode usage = c.get("usage");
      JsonNode row = c.get("row");
      String client = text(usage, "clientCode").isEmpty() ? text(c, "writerClientCode") : text(usage, "clientCode");
      String reference = text(usage, "reference");
      String got =
          Meters.usagePayload(
              text(row, "id"),
              text(usage, "meter"),
              usage.get("quantity").asLong(),
              Instant.parse(text(usage, "occurredAt")),
              client,
              text(usage, "correlationId"),
              reference.isEmpty() ? null : reference);
      assertThat(got).as(text(c, "name")).isEqualTo(text(row, "payload"));
      assertThat(text(row, "type")).isEqualTo("USAGE");
    }
  }

  @Test
  void usageRefusalsAreThePlatformSdks() {
    JsonNode invalid = JsonVectors.read("outbox/outbox-usage.json").get("invalid");
    assertThat(invalid.size()).isPositive();
    List<String> skipped = new ArrayList<>();
    int checked = 0;
    for (JsonNode c : invalid) {
      String name = text(c, "name");
      JsonNode usage = c.get("usage");
      Meter meter = new Meter(text(usage, "meter"), "count", "A meter", "");
      if (text(c, "code").equals("METER_INVALID")) {
        // a meter is declared in code: a malformed one is a start-up problem of the module
        assertThat(meter.problems(null)).as(name).isNotEmpty();
        checked++;
        continue;
      }
      String client = text(usage, "clientCode").isEmpty() ? text(c, "writerClientCode") : text(usage, "clientCode");
      String correlation = text(usage, "correlationId");
      if (!text(usage, "id").isEmpty()) {
        skipped.add(name + ": the framework generates the id; a caller cannot set one");
        continue;
      }
      if (text(usage, "occurredAt").isEmpty()) {
        skipped.add(name + ": the instant is always the clock's");
        continue;
      }
      if (correlation.isEmpty()) {
        skipped.add(name + ": a Context always has a correlation id");
        continue;
      }
      if (client.isBlank()) {
        skipped.add(name + ": a Context always has a client, and a ClientId is never blank");
        continue;
      }
      Meters meters =
          new Meters(
              Meters.Driver.PLATFORM,
              Map.of(meter.code(), meter),
              new MeteringTestPlatform("shop"),
              new Ids(CLOCK),
              CLOCK,
              Duration.ofSeconds(10),
              Duration.ofMillis(500),
              Metrics.noop().counter("r_total", "r", "meter"),
              Metrics.noop().counter("c_total", "c", "meter", "outcome"),
              Metrics.noop().counter("f_total", "f", "meter", "code"));
      Context cx = Context.of(new ClientId(client)).withCorrelationId(new CorrelationId(correlation));
      String reference = text(usage, "reference");
      long quantity = usage.get("quantity").asLong();
      assertThatIllegalArgumentException()
          .as(name)
          .isThrownBy(() -> {
            if (reference.isEmpty()) {
              meters.record(cx, meter, quantity);
            } else {
              meters.record(cx, meter, quantity, reference);
            }
          });
      checked++;
    }
    // three meters, three quantities, the reference and the platform client are refused; the two
    // ids, the missing instant, the missing correlation id and the two blank clients cannot be said
    assertThat(checked).isEqualTo(8);
    assertThat(skipped).hasSize(6);
  }
}
