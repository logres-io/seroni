package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static io.logres.seroni.flowcatalyst.Receiving.SECRET;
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

/**
 * {@link ReceiverTesting#deliver(TestClient, String, java.time.Instant, String,
 * ReceiverTesting.Delivery)}: a signed delivery to a named dispatch endpoint.
 */
class ReceiverTestingNamedEndpointTest {

  static final String TYPE = "orders:reminders:send";
  static final String ITEM =
      "{\"id\":\"0HZXEQ5Y8JY5Z\",\"kind\":\"TASK\",\"code\":\"" + TYPE + "\",\"source\":\"orders\","
          + "\"targetUrl\":\"https://orders.example.com/fc/dispatch/reminders\","
          + "\"payload\":\"{\\\"orderId\\\":\\\"42\\\"}\",\"payloadContentType\":\"application/json\","
          + "\"dataOnly\":false,\"clientCode\":\"acme\"}";

  @TempDir Path dir;

  FakePlatform platform;
  Running<Receiving.Rig> app;
  TestClient client;
  final List<String> handled = new CopyOnWriteArrayList<>();

  @BeforeEach
  void start() {
    platform = FakePlatform.start();
    app =
        Receiving.start(
            dir,
            Receiving.env(platform),
            () -> NOW,
            r -> {
              // the same job code on the default endpoint and on two named ones
              r.onDispatch(TYPE, (ctx, d) -> ack("default", ctx.client().value(), d));
              r.onDispatch("reminders", TYPE, (ctx, d) -> ack("reminders", ctx.client().value(), d));
              r.onDispatch("notices", TYPE, (ctx, d) -> ack("notices", ctx.client().value(), d));
            });
    client = Receiving.client(app);
  }

  private DispatchResult ack(String who, String client, DispatchDelivery delivery) {
    handled.add(who + "|" + client + "|" + delivery.jobId());
    return DispatchResult.ack();
  }

  @AfterEach
  void stop() {
    app.close();
    platform.close();
  }

  @Test
  void aDeliveryToANamedEndpointRunsThatEndpointsHandlerAndNotTheDefaultOnes() {
    ReceiverTesting.Delivery delivery = ReceiverTesting.Delivery.ofJob(ITEM);

    TestResponse r = ReceiverTesting.deliver(client, SECRET, NOW, "reminders", delivery);

    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body()).isEqualTo("{\"ack\":true}");
    assertThat(handled).containsExactly("reminders|acme|0HZXEQ5Y8JY5Z");
  }

  @Test
  void theOverloadWithoutANameAndAnEmptyNameGoToTheDefaultEndpoint() {
    ReceiverTesting.Delivery delivery = ReceiverTesting.Delivery.ofJob(ITEM);

    assertThat(ReceiverTesting.deliver(client, SECRET, NOW, delivery).status()).isEqualTo(200);
    assertThat(ReceiverTesting.deliver(client, SECRET, NOW, "", delivery).status()).isEqualTo(200);

    assertThat(handled).containsExactly("default|acme|0HZXEQ5Y8JY5Z", "default|acme|0HZXEQ5Y8JY5Z");
  }

  @Test
  void anEndpointWithoutHandlersIsNotFoundAndAWrongSecretIsRefused() {
    ReceiverTesting.Delivery delivery = ReceiverTesting.Delivery.ofJob(ITEM);

    assertThat(ReceiverTesting.deliver(client, SECRET, NOW, "nobody", delivery).status()).isEqualTo(404);
    assertThat(ReceiverTesting.deliver(client, "not-the-secret", NOW, "notices", delivery).status())
        .isEqualTo(401);

    assertThat(handled).isEmpty();
  }

  @Test
  void aMalformedNameIsRefusedBeforeAnythingIsSent() {
    ReceiverTesting.Delivery delivery = ReceiverTesting.Delivery.ofJob(ITEM);

    for (String name : new String[] {"BadName", "a/b", "../scheduled-jobs", "-x", "a b", "a".repeat(65)}) {
      assertThatIllegalArgumentException()
          .isThrownBy(() -> ReceiverTesting.deliver(client, SECRET, NOW, name, delivery))
          .withMessageContaining("is malformed: use [a-z0-9][a-z0-9._-]{0,63}");
    }
    assertThat(handled).isEmpty();
  }
}
