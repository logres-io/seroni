package io.logres.seroni.httpclient;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.net.URI;
import java.time.Duration;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class FakeHttpClientsTest {

  private record Rate(String rate) {}

  @Test
  void stubsSequencesRetriesAndPreventsStrayRequests() {
    FakeHttpClients fake =
        FakeHttpClients.create()
            .onSequence(
                RequestMethod.GET,
                "api.example.test/v1/rates/*",
                FakeHttpClients.FakeResponse.failedConnection(),
                FakeHttpClients.FakeResponse.status(503),
                FakeHttpClients.FakeResponse.json(200, Map.of("rate", "18.50")));

    try (HttpClients engine = fake.engine()) {
      ServiceClient rates =
          engine.service(
              ServiceOptions.builder("rates", URI.create("https://api.example.test/v1"))
                  .retry(RetryPolicy.defaults().withBackoff(Duration.ZERO, Duration.ZERO))
                  .build());

      Rate got = rates.get("/rates/{pair}").pathParam("pair", "USD-ZAR").sendJson(Rate.class);
      assertEquals("18.50", got.rate());

      fake.assertSentCount(3);
      fake.assertSent(
          r -> r.method() == RequestMethod.GET && "/v1/rates/USD-ZAR".equals(r.path()));
      fake.assertNotSent(r -> "/v1/other".equals(r.path()));

      // Unmatched path is refused by default (no stray requests).
      assertThrows(HttpClientException.class, () -> rates.get("/unmatched").send());
    }
  }
}
