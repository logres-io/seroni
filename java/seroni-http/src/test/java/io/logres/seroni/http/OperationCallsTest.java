package io.logres.seroni.http;

import io.logres.seroni.validate.Rules;
import io.logres.seroni.validate.Validator;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;

/**
 * Calling a typed operation's own route in process ({@link OperationCalls}, MCP contract sections 6
 * and 15): what an adapter such as the MCP module uses.
 */
class OperationCallsTest {

  record Thing(String id, String query, String auth, String correlation) {}

  record NameBody(String name) {
    static final Validator<NameBody> V = Validator.of(NameBody.class).field("name", NameBody::name, Rules.notBlank());
  }

  static final PathParam<String> ID = PathParam.string("id");
  static final QueryParam<List<String>> TAGS = QueryParam.string("tag").list();
  static final QueryParam<Integer> LIMIT = QueryParam.integer("limit").defaultValue(5);

  static final Operation<NoBody, Thing> READ =
      Operation.get("/things/{id}", Thing.class).id("readThing").path(ID).query(TAGS, LIMIT).permission("t:thing:read").build();
  static final Operation<NameBody, Thing> CREATE =
      Operation.post("/things", NameBody.V, Thing.class).id("createThing").status(201).permission("t:thing:write").build();
  static final Operation<NoBody, Thing> BROKEN = Operation.get("/broken", Thing.class).id("brokenThing").build();
  // never declared or bound: a declared operation must be bound, or start-up stops
  static final Operation<NoBody, Thing> UNBOUND = Operation.get("/unbound", Thing.class).id("unboundThing").build();

  static final ContextResolver RESOLVER =
      request -> {
        String perms = request.header("X-Perms");
        if (perms == null) {
          throw new HttpException(401, "UNAUTHENTICATED", "sign in");
        }
        return Context.of(new ClientId("acme")).withPermissions(Set.copyOf(Arrays.asList(perms.split(","))));
      };

  final AtomicReference<@Nullable OperationResult> result = new AtomicReference<>();
  final AtomicReference<@Nullable Throwable> thrown = new AtomicReference<>();

  /** A client whose route {@code POST /agent} makes the given call and keeps what it returned. */
  TestClient client(Function<Request, OperationResult> call) {
    Routes routes = new Routes();
    routes.declare(List.of(READ, CREATE, BROKEN));
    Middleware stamp = (request, next) -> next.handle(request).header("X-Route-Middleware", "ran");
    routes.bind(
        READ,
        r -> {
          String query = r.raw().rawQuery();
          String auth = r.raw().header("Authorization");
          return Outcome.ok(
              new Thing(
                  r.path(ID) + "/" + r.query(LIMIT),
                  query == null ? "" : query,
                  auth == null ? "" : auth,
                  r.context().correlationId().value()));
        },
        RouteOptions.none().with(stamp));
    routes.bind(CREATE, r -> Outcome.ok(new Thing(r.body().name(), "", "", "")));
    routes.bind(
        BROKEN,
        r -> {
          throw new IllegalStateException("no");
        });
    routes.post(
        "/agent",
        request -> {
          try {
            result.set(call.apply(request));
          } catch (RuntimeException e) {
            thrown.set(e);
          }
          return Response.empty(204);
        },
        RouteOptions.requiresContext());
    routes.get(
        "/outside",
        request -> {
          try {
            OperationCalls.call(request, READ, call(Map.of("id", "1"), Map.of(), new byte[0], 1000));
          } catch (RuntimeException e) {
            thrown.set(e);
          }
          return Response.empty(204);
        });
    return TestClient.of(routes, RESOLVER);
  }

  interface Middleware extends io.logres.seroni.pipeline.Middleware<Request, Response> {}

  static OperationCall call(Map<String, String> path, Map<String, List<String>> query, byte[] body, long max) {
    return new OperationCall(path, query, body, max);
  }

  OperationResult ran() {
    OperationResult r = result.get();
    assertThat(r).as("the call returned nothing; it threw %s", thrown.get()).isNotNull();
    return r;
  }

  static String body(OperationResult r) {
    return new String(r.body(), StandardCharsets.UTF_8);
  }

  @Test
  void aCallRunsTheOperationsRouteAsTheCaller() {
    client(r -> OperationCalls.call(r, READ, call(Map.of("id", "a b/c"), Map.of("tag", List.of("x&y", "z"), "limit", List.of("2")), new byte[0], 10_000)))
        .post("/agent")
        .header("X-Perms", "t:thing:read")
        .header("Authorization", "Bearer abc")
        .header("X-Correlation-Id", "corr-1")
        .send();
    OperationResult r = ran();
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.tooLarge()).isFalse();
    assertThat(body(r))
        .isEqualTo("{\"id\":\"a b/c/2\",\"query\":\"limit=2&tag=x%26y&tag=z\",\"auth\":\"Bearer abc\",\"correlation\":\"corr-1\"}");
    assertThat(r.header("X-Route-Middleware")).isEqualTo("ran");
    assertThat(r.header("content-type")).isEqualTo("application/json");
  }

  @Test
  void thePermissionCheckAndValidationAreTheRoutesOwn() {
    client(r -> OperationCalls.call(r, READ, call(Map.of("id", "1"), Map.of(), new byte[0], 10_000)))
        .post("/agent")
        .header("X-Perms", "t:other")
        .send();
    assertThat(ran().status()).isEqualTo(403);
    client(r -> OperationCalls.call(r, CREATE, call(Map.of(), Map.of(), "{\"name\":\" \"}".getBytes(StandardCharsets.UTF_8), 10_000)))
        .post("/agent")
        .header("X-Perms", "t:thing:write")
        .send();
    OperationResult r = ran();
    assertThat(r.status()).isEqualTo(400);
    assertThat(body(r)).contains("\"error\":\"VALIDATION\"", "\"name\"");
    client(r2 -> OperationCalls.call(r2, CREATE, call(Map.of(), Map.of(), "{\"name\":\"box\"}".getBytes(StandardCharsets.UTF_8), 10_000)))
        .post("/agent")
        .header("X-Perms", "t:thing:write")
        .send();
    assertThat(ran().status()).isEqualTo(201);
  }

  @Test
  void aFailureIsTheFrameworksEnvelopeAndALargeAnswerIsNotKept() {
    client(r -> OperationCalls.call(r, BROKEN, call(Map.of(), Map.of(), new byte[0], 10_000)))
        .post("/agent")
        .header("X-Perms", "x")
        .send();
    OperationResult r = ran();
    assertThat(r.status()).isEqualTo(500);
    assertThat(body(r)).isEqualTo("{\"error\":\"INTERNAL\",\"message\":\"internal error\"}");
    client(r2 -> OperationCalls.call(r2, READ, call(Map.of("id", "1"), Map.of(), new byte[0], 10)))
        .post("/agent")
        .header("X-Perms", "t:thing:read")
        .send();
    r = ran();
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.tooLarge()).isTrue();
    assertThat(r.body()).isEmpty();
  }

  @Test
  void aCallThatCannotBeMadeIsADefect() {
    TestClient c = client(r -> OperationCalls.call(r, UNBOUND, call(Map.of(), Map.of(), new byte[0], 10_000)));
    c.post("/agent").header("X-Perms", "x").send();
    assertThat(thrown.get()).isInstanceOf(IllegalStateException.class);
    thrown.set(null);
    client(r -> OperationCalls.call(r, READ, call(Map.of(), Map.of(), new byte[0], 10_000)))
        .post("/agent")
        .header("X-Perms", "t:thing:read")
        .send();
    assertThat(thrown.get()).isInstanceOf(IllegalArgumentException.class);
    thrown.set(null);
    // a route that resolves no caller has no context to run the operation as
    client(r -> OperationCalls.call(r, READ, call(Map.of("id", "1"), Map.of(), new byte[0], 10_000))).get("/outside").send();
    assertThat(thrown.get()).isInstanceOf(IllegalStateException.class);
  }
}
