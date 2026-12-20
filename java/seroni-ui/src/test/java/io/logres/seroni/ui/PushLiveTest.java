package io.logres.seroni.ui;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.ui.kit.Markup;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

/**
 * {@link PushLive}, the server-rendered live bridge. A service does not host push streams (push
 * contract section 18), so the bridge renders on connect and then on its fallback poll.
 */
class PushLiveTest {

  private static Routes liveRoute(Views views, AtomicInteger renders, int stopAfter, PushLive.Options options) {
    Routes routes = new Routes();
    routes.get(
        "/live",
        req ->
            PushLive.streamUntil(
                req,
                views,
                patches -> {
                  int n = renders.incrementAndGet();
                  patches.outer(Markup.raw("<div id=\"board\">v" + n + "</div>"));
                  return n < stopAfter;
                },
                options));
    return routes;
  }

  @Test
  void rendersOnceOnConnectWhenTheFallbackPollIsOff() {
    Views views = Views.builder(UiAssets.load()).build();
    AtomicInteger renders = new AtomicInteger();
    Routes routes = new Routes();
    routes.get(
        "/live",
        req ->
            PushLive.stream(
                req,
                views,
                null,
                Context.of(new ClientId("acme")),
                List.of("orders:board:main"),
                patches -> {
                  int n = renders.incrementAndGet();
                  patches.outer(Markup.raw("<div id=\"board\">v" + n + "</div>"));
                },
                PushLive.Options.defaults().withFallbackPoll(Duration.ZERO)));

    TestResponse resp = TestClient.of(routes).get("/live").header("Datastar-Request", "true").send();

    assertThat(resp.status()).isEqualTo(200);
    assertThat(resp.body()).contains("event: datastar-patch-elements");
    assertThat(resp.body()).contains("<div id=\"board\">v1</div>");
    assertThat(renders.get()).isEqualTo(1);
  }

  @Test
  @Timeout(value = 30, unit = TimeUnit.SECONDS)
  void refreshesOnTheFallbackPollUntilTheRenderEndsTheStream() {
    Views views = Views.builder(UiAssets.load()).build();
    AtomicInteger renders = new AtomicInteger();
    Routes routes =
        liveRoute(views, renders, 3, PushLive.Options.defaults().withFallbackPoll(Duration.ofMillis(50)));

    TestResponse resp = TestClient.of(routes).get("/live").header("Datastar-Request", "true").send();

    assertThat(renders.get()).isEqualTo(3);
    assertThat(resp.body()).contains("<div id=\"board\">v1</div>", "<div id=\"board\">v2</div>", "<div id=\"board\">v3</div>");
  }

  @Test
  @Timeout(value = 30, unit = TimeUnit.SECONDS)
  void withoutAnInitialRenderTheFirstRenderIsTheFirstPoll() {
    Views views = Views.builder(UiAssets.load()).build();
    AtomicInteger renders = new AtomicInteger();
    Routes routes =
        liveRoute(
            views,
            renders,
            2,
            PushLive.Options.defaults().withoutInitialRender().withFallbackPoll(Duration.ofMillis(50)));

    TestResponse resp = TestClient.of(routes).get("/live").header("Datastar-Request", "true").send();

    assertThat(renders.get()).isEqualTo(2);
    assertThat(resp.body()).contains("<div id=\"board\">v1</div>", "<div id=\"board\">v2</div>");
  }
}
