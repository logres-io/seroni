package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.net.URI;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;

/** {@link JobType}: declared dispatch job types (write-path contract section 7b). */
class JobTypeTest {

  record InvoiceExport(String invoiceId, List<Integer> amounts) {}

  static final JobType<InvoiceExport> EXPORT = JobType.of("shop:billing:export-invoice", InvoiceExport.class);

  static final URI TARGET = URI.create("https://billing.example.com/export");

  @Test
  void aCodeIsCheckedWhereTheJobTypeIsDeclared() {
    for (String code :
        new String[] {
          "", "orders", "orders:", ":export", "Orders:billing:export", "1orders:export",
          "orders_x:export", "orders:billing:*", "*", "orders:*", "orders::export", "orders:billing:",
          "orders:bill ing", "orders:billing:export\n", "orders:billing/export",
          "orders:faktura:export-\u00fc", "orders:" + "x".repeat(249)
        }) {
      assertThatIllegalArgumentException()
          .as(code)
          .isThrownBy(() -> JobType.of(code, InvoiceExport.class))
          .withMessageContaining("invalid job type code")
          .withMessageContaining("at most 255 characters");
    }
    for (String code :
        new String[] {
          "orders:export", "orders:billing:export", "orders:Billing.v2_x-y:export", "a:b",
          "orders:" + "x".repeat(248)
        }) {
      JobType<InvoiceExport> type = JobType.of(code, InvoiceExport.class);
      assertThat(type.code()).isEqualTo(code);
      assertThat(type.payloadType()).isEqualTo(InvoiceExport.class);
      // every job type's code is one the string builder accepts
      assertThat(DispatchJob.builder(code, TARGET).build().code()).isEqualTo(code);
    }
  }

  /** The job a job type makes is the string builder's job, option for option. */
  @Test
  void aJobTypesJobIsTheStringBuildersJob() {
    InvoiceExport payload = new InvoiceExport("inv_9", List.of(1, 2));
    Instant due = Instant.parse("2026-12-18T09:00:00Z");
    assertThat(EXPORT.builder(TARGET, payload).build())
        .isEqualTo(DispatchJob.builder(EXPORT.code(), TARGET).jsonPayload(payload).build());
    DispatchJob typed =
        withOptions(EXPORT.builder(TARGET, payload), due).build();
    DispatchJob plain =
        withOptions(DispatchJob.builder(EXPORT.code(), TARGET).jsonPayload(payload), due).build();
    assertThat(typed).isEqualTo(plain);
    assertThat(typed.payload()).isEqualTo("{\"invoiceId\":\"inv_9\",\"amounts\":[1,2]}");
    assertThat(typed.payloadContentType()).isEqualTo("application/json");
  }

  private static DispatchJob.Builder withOptions(DispatchJob.Builder b, Instant due) {
    return b.id("0ABCDEFGHJKMT")
        .kind(DispatchJob.Kind.EVENT)
        .source("shop:billing")
        .subject("billing.invoice.inv_9")
        .dataOnly(true)
        .externalId("ext-1")
        .eventId("0ABCDEFGHJKMR")
        .subscriptionId("sub_1")
        .serviceAccountId("sa_1")
        .dispatchPoolCode("exports")
        .messageGroup("invoice:inv_9")
        .mode(DispatchJob.Mode.BLOCK_ON_ERROR)
        .sequence(2)
        .timeoutSeconds(15)
        .maxRetries(4)
        .metadata("tenant", "acme")
        .metadata("attempt", "1")
        .queue(DispatchJob.Queue.HIGH_PRIORITY)
        .descriptor("export one invoice")
        .connectionCode("billing")
        .idempotencyKey("export:inv_9")
        .scheduledFor(due)
        .expiresAt(due.plusSeconds(3600));
  }

  @Test
  void aPayloadOptionIsRefusedBecauseThePayloadIsTheArgument() {
    InvoiceExport payload = new InvoiceExport("inv_9", List.of());
    assertThatIllegalStateException()
        .isThrownBy(() -> EXPORT.builder(TARGET, payload).jsonPayload(java.util.Map.of("invoiceId", "x")))
        .withMessageContaining("job type shop:billing:export-invoice")
        .withMessageContaining("jsonPayload cannot be given to a job type's builder");
    assertThatIllegalStateException()
        .isThrownBy(() -> EXPORT.builder(TARGET, payload).payload("hello", "text/plain"))
        .withMessageContaining("payload cannot be given to a job type's builder");
    // the string builder still takes both
    assertThat(DispatchJob.builder(EXPORT.code(), TARGET).payload("hello", "text/plain").build().payload())
        .isEqualTo("hello");
  }

  /** The options are the builder's: a rule they break is refused with the builder's words. */
  @Test
  void theOptionsAreCheckedAsTheStringBuildersAre() {
    InvoiceExport payload = new InvoiceExport("inv_9", List.of());
    assertThatThrownBy(() -> JobType.of("shop:x", InvoiceExport.class).builder(URI.create("ftp://h.example/x"), payload).build())
        .hasSameClassAs(catchBuild(DispatchJob.builder("shop:x", URI.create("ftp://h.example/x"))))
        .hasMessage(catchBuild(DispatchJob.builder("shop:x", URI.create("ftp://h.example/x"))).getMessage());
    assertThatThrownBy(() -> EXPORT.builder(TARGET, payload).sequence(0).build())
        .hasMessage(catchBuild(DispatchJob.builder(EXPORT.code(), TARGET).sequence(0)).getMessage());
    assertThatThrownBy(() -> EXPORT.builder(TARGET, payload).id("not an id").build())
        .hasMessage(catchBuild(DispatchJob.builder(EXPORT.code(), TARGET).id("not an id")).getMessage());
  }

  private static Throwable catchBuild(DispatchJob.Builder b) {
    return org.assertj.core.api.Assertions.catchThrowable(b::build);
  }

  @Test
  void aNullPayloadIsRefused() {
    assertThatThrownBy(() -> EXPORT.builder(TARGET, null)).isInstanceOf(NullPointerException.class);
  }

  @Test
  void dataDecodesIntoThePayloadType() throws Exception {
    tools.jackson.databind.ObjectMapper m = Json.newMapper();
    assertThat(EXPORT.decode(m.readTree("{\"invoiceId\":\"inv_9\",\"amounts\":[1,2],\"extra\":true}")))
        .isEqualTo(new InvoiceExport("inv_9", List.of(1, 2)));
    assertThatIllegalArgumentException().isThrownBy(() -> EXPORT.decode(m.readTree("{\"amounts\":\"two\"}")));
    assertThatIllegalArgumentException().isThrownBy(() -> EXPORT.decode(m.readTree("null")));
    assertThatIllegalArgumentException().isThrownBy(() -> EXPORT.decode(m.readTree("[1]")));
  }
}
