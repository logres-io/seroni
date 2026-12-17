package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static io.logres.seroni.flowcatalyst.Receiving.SECRET;
import static io.logres.seroni.flowcatalyst.Receiving.TS;
import static io.logres.seroni.flowcatalyst.Receiving.sign;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.core.Running;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Named multi-subscriber dispatch endpoints ({@code POST {prefix}/dispatch/{endpoint}}). */
class NamedDispatchReceiverTest {

  static final String TYPE = "orders:billing:invoice:created";
  static final String ENVELOPE =
      """
      {"id":"JOB_ID","type":"orders:billing:invoice:created","attemptNumber":1,\
      "source":"orders:billing","subject":"billing.invoice.42","correlationId":"corr-1",\
      "messageGroup":"billing:invoice:42","clientId":"clt_1","clientCode":"acme",\
      "data":{"invoiceId":"42"}}""";

  @TempDir Path dir;

  FakePlatform platform;
  Running<Receiving.Rig> app;

  @BeforeEach
  void setUp() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void tearDown() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  @Test
  void multipleNamedEndpointsReceiveSameEventTypeIndependently() {
    List<String> received = new CopyOnWriteArrayList<>();

    app =
        Receiving.start(
            dir,
            Receiving.env(platform),
            () -> NOW,
            r -> {
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> r.onDispatch("BadName", TYPE, (ctx, d) -> DispatchResult.ack()));
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> r.onDispatch("a/b", TYPE, (ctx, d) -> DispatchResult.ack()));
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> r.onDispatch("", TYPE, (ctx, d) -> DispatchResult.ack()));

              r.onDispatch(
                  TYPE,
                  (ctx, d) -> {
                    received.add("default:" + d.jobId());
                    return DispatchResult.ack();
                  });
              r.onDispatch(
                  "notices",
                  TYPE,
                  (ctx, d) -> {
                    received.add("notices:" + d.jobId());
                    return DispatchResult.ack();
                  });
              r.onDispatch(
                  "registers",
                  "orders:billing:*",
                  (ctx, d) -> {
                    received.add("registers:" + d.jobId());
                    return DispatchResult.defer();
                  });
              r.onDispatch(
                  "haul-link",
                  TYPE,
                  (ctx, d) -> {
                    received.add("haul-link:" + d.jobId());
                    return DispatchResult.ack();
                  });

              // Duplicate on the same endpoint is still rejected.
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> r.onDispatch("notices", TYPE, (ctx, d) -> DispatchResult.ack()));
            });

    TestClient client = Receiving.client(app);

    assertThat(post(client, "/fc/dispatch", "dj_default").status()).isEqualTo(200);
    assertThat(post(client, "/fc/dispatch/notices", "dj_notices").status()).isEqualTo(200);
    TestResponse reg = post(client, "/fc/dispatch/registers", "dj_registers");
    assertThat(reg.status()).isEqualTo(200);
    assertThat(reg.tree().get("ack").asBoolean()).isFalse();
    assertThat(post(client, "/fc/dispatch/haul-link", "dj_haul").status()).isEqualTo(200);

    // Unregistered named endpoint returns 404 before signature checks.
    TestResponse unknown = client.post("/fc/dispatch/unknown").body("{}").send();
    assertThat(unknown.status()).isEqualTo(404);

    assertThat(received)
        .containsExactly(
            "default:dj_default",
            "notices:dj_notices",
            "registers:dj_registers",
            "haul-link:dj_haul");
  }

  @Test
  void namedOnlyAppReturns404OnDefaultEndpointAndEnforcesSignatureOnNamed() {
    app =
        Receiving.start(
            dir,
            Receiving.env(platform),
            () -> NOW,
            r -> r.onDispatch("pm", TYPE, (ctx, d) -> DispatchResult.ack()));

    TestClient client = Receiving.client(app);
    assertThat(client.post("/fc/dispatch").body("{}").send().status()).isEqualTo(404);
    assertThat(client.post("/fc/dispatch/pm").body("{}").send().status()).isEqualTo(401);
    assertThat(post(client, "/fc/dispatch/pm", "dj_pm").status()).isEqualTo(200);
  }

  private static TestResponse post(TestClient client, String path, String jobId) {
    String body = ENVELOPE.replace("JOB_ID", jobId);
    return client
        .post(path)
        .header("Content-Type", "application/json")
        .header("X-Dispatch-Job-Id", jobId)
        .header("X-Event-Type", TYPE)
        .header("X-FlowCatalyst-Client", "clt_1:acme")
        .header("X-FlowCatalyst-Timestamp", TS)
        .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
        .body(body)
        .send();
  }
}
