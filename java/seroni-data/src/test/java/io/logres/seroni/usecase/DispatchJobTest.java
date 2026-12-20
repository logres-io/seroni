package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.core.Ids;
import java.net.URI;
import java.time.InstantSource;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** {@link DispatchJob}: defaults and the platform's rules, checked when built (section 7a). */
class DispatchJobTest {

  static final URI TARGET = URI.create("https://billing.example.com/hooks/export");

  static DispatchJob.Builder job() {
    return DispatchJob.builder("orders:billing:export", TARGET);
  }

  @Test
  void defaults() {
    DispatchJob j = job().build();
    assertThat(j.kind()).isEqualTo(DispatchJob.Kind.TASK);
    assertThat(j.source()).isEqualTo("orders");
    assertThat(j.payload()).isEqualTo("{}");
    assertThat(j.payloadContentType()).isEqualTo("application/json");
    assertThat(j.dataOnly()).isFalse();
    assertThat(j.id()).isNull();
    assertThat(j.platformClientId()).isNull();
    assertThat(j.mode()).isNull();
    assertThat(j.sequence()).isNull();
    assertThat(j.timeoutSeconds()).isNull();
    assertThat(j.maxRetries()).isNull();
    assertThat(j.metadata()).isEmpty();
  }

  @Test
  void jsonPayloadUsesTheFrameworkMapper() {
    record Body(String invoiceId, int lines) {}
    DispatchJob j = job().jsonPayload(new Body("inv_1", 3)).build();
    assertThat(j.payload()).isEqualTo("{\"invoiceId\":\"inv_1\",\"lines\":3}");
    assertThat(j.payloadContentType()).isEqualTo("application/json");
  }

  @Test
  void theCodeNeedsAnApplicationSegment() {
    for (String bad : new String[] {"export", ":export", "Orders:export", "orders:", "orders: x", "1x:y", "o".repeat(250) + ":abcdef"}) {
      assertThatIllegalArgumentException()
          .as(bad)
          .isThrownBy(() -> DispatchJob.builder(bad, TARGET).build());
    }
    assertThat(DispatchJob.builder("o:x", TARGET).build().source()).isEqualTo("o");
  }

  @Test
  void theTargetMustBeAnAbsoluteHttpUrlWithAHostAndNoUserInfo() {
    for (String bad :
        new String[] {
          "/relative", "ftp://h/x", "mailto:a@b.c", "https:///nohost", "https://user:pw@h.example/x",
          "file:///etc/passwd"
        }) {
      assertThatIllegalArgumentException()
          .as(bad)
          .isThrownBy(() -> DispatchJob.builder("orders:x", URI.create(bad)).build());
    }
    assertThat(DispatchJob.builder("orders:x", URI.create("HTTP://h.example:8080/a?b=c")).build())
        .isNotNull();
  }

  @Test
  void platformIdsFitTheirColumns() {
    assertThatIllegalArgumentException().isThrownBy(() -> job().id("x".repeat(18)).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().id("").build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().id("a b").build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().platformClientId("acme corp").build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().dispatchPoolId("p".repeat(18)).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().subscriptionId("s:1").build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().serviceAccountId("").build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().eventId("e/1").build());
    assertThat(job().id("0HZXEQ5Y8JY5Z").platformClientId("clt_0HZXEQ5Y8J").build().id())
        .isEqualTo("0HZXEQ5Y8JY5Z");
  }

  /** The platform reads a job's creation time from its id and treats a repeat as the same job. */
  @Test
  void aJobIdIsATsid() {
    for (String bad :
        new String[] {"job-1", "0hzxeq5y8jy5z", "8000000000000", "0HZXEQ5Y8JY5", "ord_0HZXEQ5Y8JY5Z"}) {
      assertThatIllegalArgumentException()
          .as(bad)
          .isThrownBy(() -> job().id(bad).build())
          .withMessage(DispatchJob.ID_NOT_TSID);
    }
    String generated = new Ids(InstantSource.system()).generate();
    assertThat(job().id(generated).build().id()).isEqualTo(generated);
  }

  @Test
  void textFieldsFitTheirColumns() {
    String tooLong = "x".repeat(256);
    assertThatIllegalArgumentException().isThrownBy(() -> job().source(tooLong).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().source(" ").build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().subject(tooLong).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().externalId("").build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().messageGroup(tooLong).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().descriptor(tooLong).build());
    assertThatIllegalArgumentException()
        .isThrownBy(() -> job().payload("x", "t".repeat(101)).build());
    assertThat(job().messageGroup("x".repeat(255)).build().messageGroup()).hasSize(255);
  }

  @Test
  void numbersTheplatformWouldTurnIntoDefaultsAreRefused() {
    assertThatIllegalArgumentException().isThrownBy(() -> job().sequence(0).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().timeoutSeconds(0).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().maxRetries(0).build());
    assertThatIllegalArgumentException().isThrownBy(() -> job().maxRetries(-1).build());
    assertThat(job().maxRetries(1).timeoutSeconds(1).sequence(1).build().maxRetries()).isEqualTo(1);
  }

  @Test
  void metadataKeepsInsertionOrderAndRefusesBlankKeysAndTooMany() {
    DispatchJob j = job().metadata("b", "2").metadata("a", "1").metadata("b", "3").build();
    assertThat(j.metadata()).containsExactly(Map.entry("b", "3"), Map.entry("a", "1"));
    assertThatIllegalArgumentException().isThrownBy(() -> job().metadata(" ", "x").build());
    DispatchJob.Builder many = job();
    for (int i = 0; i <= DispatchJob.METADATA_MAX; i++) {
      many.metadata("k" + i, "v");
    }
    assertThatIllegalArgumentException().isThrownBy(many::build);
  }

  @Test
  void theIdempotencyKeyIsNotBlankAndAtMost100Bytes() {
    DispatchJob.Builder b = DispatchJob.builder("orders:x", URI.create("https://a.example.com"));
    assertThat(b.idempotencyKey("k".repeat(100)).build().idempotencyKey()).hasSize(100);
    assertThatIllegalArgumentException()
        .isThrownBy(() -> DispatchJob.builder("orders:x", URI.create("https://a.example.com")).idempotencyKey(" ").build())
        .withMessageContaining("idempotencyKey");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> DispatchJob.builder("orders:x", URI.create("https://a.example.com")).idempotencyKey("k".repeat(101)).build())
        .withMessageContaining("idempotencyKey");
    // bytes, not characters: 50 two-byte characters fit, 51 do not
    assertThat(DispatchJob.builder("orders:x", URI.create("https://a.example.com")).idempotencyKey("\u00e9".repeat(50)).build().idempotencyKey()).hasSize(50);
    assertThatIllegalArgumentException()
        .isThrownBy(() -> DispatchJob.builder("orders:x", URI.create("https://a.example.com")).idempotencyKey("\u00e9".repeat(51)).build());
  }

  @Test
  void theConnectionIdIsAPlatformId() {
    assertThat(DispatchJob.builder("orders:x", URI.create("https://a.example.com")).connectionId("con_0HZXEQ5Y8J").build().connectionId())
        .isEqualTo("con_0HZXEQ5Y8J");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> DispatchJob.builder("orders:x", URI.create("https://a.example.com")).connectionId("con 1").build())
        .withMessageContaining("connectionId");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> DispatchJob.builder("orders:x", URI.create("https://a.example.com")).connectionId("c".repeat(18)).build())
        .withMessageContaining("connectionId");
  }

  @Test
  void theWritersItemNamesTheContextsClientByCodeUnlessThePlatformsOrAnExplicitId() {
    OutboxWriter writer = new OutboxWriter(new io.logres.seroni.core.Ids(() -> java.time.Instant.EPOCH), () -> java.time.Instant.EPOCH);
    io.logres.seroni.context.Context acme =
        io.logres.seroni.context.Context.of(new io.logres.seroni.context.ClientId("acme"));
    io.logres.seroni.context.Context platform =
        io.logres.seroni.context.Context.of(io.logres.seroni.context.ClientId.PLATFORM);

    Map<String, Object> item = writer.dispatchJobPayload(acme, "j1", job().build());
    assertThat(item).containsEntry("clientCode", "acme").doesNotContainKey("clientId");
    // right after where clientId goes, before the subscription (the batch item's order)
    assertThat(new java.util.ArrayList<>(item.keySet())).endsWith("correlationId", "clientCode");

    assertThat(writer.dispatchJobPayload(platform, "j2", job().build())).doesNotContainKeys("clientCode", "clientId");
    assertThat(writer.dispatchJobPayload(acme, "j3", job().platformClientId("clt_0HZXEQ5Y8J").build()))
        .containsEntry("clientId", "clt_0HZXEQ5Y8J")
        .doesNotContainKey("clientCode");

    Map<String, Object> keyed =
        writer.dispatchJobPayload(acme, "j4", job().externalId("inv_1").descriptor("d").connectionId("con_1").idempotencyKey("k1").build());
    assertThat(keyed).containsEntry("connectionId", "con_1").containsEntry("idempotencyKey", "k1");
    assertThat(new java.util.ArrayList<>(keyed.keySet())).endsWith("descriptor", "connectionId", "idempotencyKey");
    assertThat(writer.dispatchJobPayload(acme, "j5", job().externalId("inv_1").build())).doesNotContainKeys("idempotencyKey", "connectionId");
  }

  // A dispatch job can be scheduled and bounded (section 7a, amendment 2026-12-03): the platform
  // holds it until scheduledFor and expires it at expiresAt. This is the framework's durable timer.

  static final java.time.Instant DUE = java.time.Instant.parse("2026-12-06T09:30:00Z");

  static Map<String, Object> item(DispatchJob job) {
    OutboxWriter writer = new OutboxWriter(new io.logres.seroni.core.Ids(() -> java.time.Instant.EPOCH), () -> java.time.Instant.EPOCH);
    return writer.dispatchJobPayload(
        io.logres.seroni.context.Context.of(new io.logres.seroni.context.ClientId("acme")), "job-1", job);
  }

  @Test
  void aJobIsScheduledAndBoundedOnlyWhenAsked() {
    assertThat(item(job().build())).doesNotContainKeys("scheduledFor", "expiresAt");
    DispatchJob timed = job().scheduledFor(DUE).expiresAt(DUE.plus(java.time.Duration.ofHours(24))).build();
    assertThat(timed.scheduledFor()).isEqualTo(DUE);
    assertThat(item(timed))
        .containsEntry("scheduledFor", "2026-12-06T09:30:00Z")
        .containsEntry("expiresAt", "2026-12-07T09:30:00Z");
  }

  @Test
  void theInstantsAreWrittenInUtcWithAFractionOf0369Digits() {
    java.time.Instant sast = java.time.OffsetDateTime.parse("2026-12-06T11:30:00.481+02:00").toInstant();
    assertThat(item(job().scheduledFor(sast).build())).containsEntry("scheduledFor", "2026-12-06T09:30:00.481Z");
    assertThat(item(job().scheduledFor(DUE.plusNanos(481_000)).build()))
        .containsEntry("scheduledFor", "2026-12-06T09:30:00.000481Z");
    assertThat(item(job().scheduledFor(DUE.plusNanos(1)).build()))
        .containsEntry("scheduledFor", "2026-12-06T09:30:00.000000001Z");
  }

  @Test
  void theTimerFieldsAreWrittenLast() {
    DispatchJob j = job().idempotencyKey("remind:ord_1").expiresAt(DUE.plus(java.time.Duration.ofHours(1))).scheduledFor(DUE).build();
    String text = Json.newMapper().writeValueAsString(item(j));
    assertThat(text)
        .endsWith("\"idempotencyKey\":\"remind:ord_1\",\"scheduledFor\":\"2026-12-06T09:30:00Z\",\"expiresAt\":\"2026-12-06T10:30:00Z\"}");
  }

  @Test
  void theTimerFieldsAreChecked() {
    // Java has no zero time: null is refused where Go refuses the zero time
    assertThatIllegalArgumentException()
        .isThrownBy(() -> job().scheduledFor(nullInstant()))
        .withMessage("scheduledFor must be an instant, not null");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> job().expiresAt(nullInstant()))
        .withMessage("expiresAt must be an instant, not null");
    assertThatIllegalArgumentException()
        .as("expiry at the due instant")
        .isThrownBy(() -> job().scheduledFor(DUE).expiresAt(DUE).build())
        .withMessage("expiresAt must be after scheduledFor");
    assertThatIllegalArgumentException()
        .as("expiry before it is due")
        .isThrownBy(() -> job().scheduledFor(DUE).expiresAt(DUE.minusSeconds(1)).build())
        .withMessage("expiresAt must be after scheduledFor");
    assertThat(job().expiresAt(DUE).build().expiresAt()).as("an expiry alone").isEqualTo(DUE);
    // the builder has no clock: an instant in the past is accepted (deliverable at once)
    assertThat(job().scheduledFor(java.time.Instant.EPOCH).build().scheduledFor()).isEqualTo(java.time.Instant.EPOCH);
  }

  @SuppressWarnings("NullAway")
  private static java.time.Instant nullInstant() {
    return null;
  }
}
