package io.logres.seroni.httpclient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.httpclient.FakeServer.Answer;
import java.io.IOException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * The library's side of attempt tracing: it knows no tracer, asks {@link ClientTracing} for every
 * attempt, sends the headers it is given and tells how the attempt ended, once (tracing contract,
 * section 6.1). The spans themselves are the framework adapter's.
 */
class ClientTracingTest {

  FakeServer server;
  HttpClients clients;
  final List<String> told = Collections.synchronizedList(new ArrayList<>());

  /** Gives each attempt a header naming it and records what the library tells. */
  final ClientTracing tracing =
      (service, method, pathTemplate, serverAddress, attempt) -> {
        told.add("attempt " + attempt + " " + method + " " + service + " " + pathTemplate + " " + serverAddress);
        return new ClientTracing.Attempt() {
          @Override
          public Map<String, String> headers() {
            return Map.of("traceparent", "tp-" + attempt);
          }

          @Override
          public void answered(int status) {
            told.add("answered " + status);
          }

          @Override
          public void failed(String what, @Nullable Throwable cause) {
            told.add("failed " + what);
          }

          @Override
          public void abandoned() {
            told.add("abandoned");
          }
        };
      };

  @BeforeEach
  void start() throws IOException {
    server = FakeServer.start();
    clients = HttpClients.create();
  }

  @AfterEach
  void stop() {
    clients.close();
    server.close();
  }

  ServiceClient client(ClientTracing with) {
    return clients.service(
        ServiceOptions.builder("orders", server.base().resolve("/v1"))
            .retry(RetryPolicy.defaults().withBackoff(Duration.ofMillis(1), Duration.ofMillis(5)))
            .tracing(with)
            .build());
  }

  @Test
  void everyAttemptIsAskedForCarriesItsHeadersAndIsToldItsEndOnce() {
    server.on("/v1/orders/ord_7", (request, n) -> n < 3 ? Answer.of(503, "{}") : Answer.of(200, "{}"));
    assertThat(client(tracing).get("/orders/{id}").pathParam("id", "ord_7").header("traceparent", "the caller's own").send().status())
        .isEqualTo(200);
    String address = server.base().getRawAuthority();
    assertThat(told)
        .containsExactly(
            "attempt 1 GET orders /orders/{id} " + address,
            "answered 503",
            "attempt 2 GET orders /orders/{id} " + address,
            "answered 503",
            "attempt 3 GET orders /orders/{id} " + address,
            "answered 200");
    assertThat(server.requests()).extracting(r -> r.header("traceparent")).containsExactly("tp-1", "tp-2", "tp-3");
  }

  @Test
  void aFailureIsToldInFixedWords() {
    ServiceClient orders =
        clients.service(
            ServiceOptions.builder("orders", server.base().resolve("/v1")).retry(RetryPolicy.none()).tracing(tracing).build());
    server.close();
    assertThat(catchThrowable(() -> orders.get("/orders").send())).isInstanceOf(HttpClientException.class);
    assertThat(told).hasSize(2);
    assertThat(told.get(1)).isEqualTo("failed could not connect");
  }

  @Test
  void aTracingThatThrowsDoesNotFailTheCall() {
    server.on("/v1/orders", Answer.of(200, "[]"));
    ClientTracing broken =
        (service, method, pathTemplate, serverAddress, attempt) -> {
          throw new IllegalStateException("a tracer's bug");
        };
    assertThat(client(broken).get("/orders").send().status()).isEqualTo(200);
    assertThat(server.requests().get(0).header("traceparent")).isNull();
  }

  @Test
  void withoutTracingNoHeaderIsAdded() {
    server.on("/v1/orders", Answer.of(200, "[]"));
    assertThat(client(ClientTracing.NONE).get("/orders").send().status()).isEqualTo(200);
    assertThat(server.requests().get(0).header("traceparent")).isNull();
  }
}
