package io.logres.seroni.http;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.StartupException;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

/** A route that is a protected resource of its own (MCP contract section 4.4). */
class ResourceRouteTest {

  private static final ResourceAudience AUDIENCE =
      new ResourceAudience("https://things.example.com/mcp", "mcp.accept-issuer-audience");

  /** Records the audiences it was asked for. */
  private static final class Recording implements ResourceResolver {
    final List<ResourceAudience> asked = new ArrayList<>();

    @Override
    public Context resolve(Request request) {
      return Context.of(new ClientId("acme"));
    }

    @Override
    public Context resolveResource(Request request, ResourceAudience audience) {
      asked.add(audience);
      return resolve(request);
    }
  }

  private static Routes routes() {
    Routes routes = new Routes();
    routes.post("/mcp", request -> Response.noContent(), RouteOptions.forResource(AUDIENCE));
    routes.get("/api/things", request -> Response.noContent(), RouteOptions.requiresContext());
    return routes;
  }

  @Test
  void aRouteForAResourceNeedsAResourceResolver() {
    ContextResolver plain = request -> Context.of(new ClientId("acme"));
    Throwable t = catchThrowable(() -> routes().compile(plain, MonotonicClock.system()));
    assertThat(t)
        .isInstanceOf(StartupException.class)
        .hasMessageContaining(
            "route POST /mcp accepts only tokens issued for its resource (RouteOptions.forResource), but the ContextResolver is not a ResourceResolver");
  }

  @Test
  void aRouteForAResourceIsResolvedByItsAudience() {
    Recording resolver = new Recording();
    TestClient client = TestClient.of(routes(), resolver);
    assertThat(client.post("/mcp").send().status()).isEqualTo(204);
    assertThat(client.get("/api/things").send().status()).isEqualTo(204);
    assertThat(resolver.asked).containsExactly(AUDIENCE);
  }

  @Test
  void theOptionsCarryTheAudience() {
    RouteOptions options = RouteOptions.forResource(ResourceAudience.of("https://a.example/mcp"));
    assertThat(options.needsContext()).isTrue();
    assertThat(options.resource()).contains(new ResourceAudience("https://a.example/mcp", ""));
    assertThat(RouteOptions.requiresContext().resource()).isEmpty();
    assertThat(catchThrowable(() -> ResourceAudience.of(" "))).isInstanceOf(IllegalArgumentException.class);
  }
}
