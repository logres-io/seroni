package io.logres.seroni.mcp;

import static io.logres.seroni.validate.Rules.maxLength;
import static io.logres.seroni.validate.Rules.notBlank;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.http.ResourceAudience;
import io.logres.seroni.http.ResourceResolver;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.QueryParam;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.validate.Validator;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.pipeline.Middleware;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/** A small application for the tests: things, with five operations and two that cannot be tools. */
final class Things {

  private Things() {}

  static final String READ = "things:thing:read";
  static final String MANAGE = "things:thing:manage";
  static final String DOOR = "things:admin:mcp:call";

  record Tag(String label) {}

  record Thing(String id, String name, List<Tag> tags) {}

  record ThingPage(List<Thing> items) {}

  record CreateBody(String name, List<Tag> tags) {
    static final Validator<CreateBody> V =
        Validator.of(CreateBody.class).field("name", CreateBody::name, notBlank(), maxLength(50));
  }

  record Blob(String text) {}

  enum ThingStatus {
    OPEN,
    CLOSED
  }

  static final PathParam<String> THING_ID = PathParam.string("thingId");
  static final QueryParam<@Nullable ThingStatus> STATUS = QueryParam.enumOf("status", ThingStatus.class).optional();
  static final QueryParam<Integer> LIMIT = QueryParam.integer("limit").defaultValue(50);
  static final QueryParam<List<String>> LABELS = QueryParam.string("label").list();

  static final Operation<NoBody, ThingPage> LIST =
      Operation.get("/api/things", ThingPage.class)
          .id("listThings")
          .summary("List things")
          .query(STATUS, LIMIT, LABELS)
          .permission(READ)
          .build();
  static final Operation<NoBody, Thing> GET =
      Operation.get("/api/things/{thingId}", Thing.class)
          .id("getThing")
          .summary("Read a thing")
          .path(THING_ID)
          .permission(READ)
          .error(404, "THING_NOT_FOUND", "there is no such thing")
          .build();
  static final Operation<CreateBody, Thing> CREATE =
      Operation.post("/api/things", CreateBody.V, Thing.class)
          .id("createThing")
          .summary("Create a thing")
          .status(201)
          .permission(MANAGE)
          .build();
  static final Operation<NoBody, NoBody> DELETE =
      Operation.delete("/api/things/{thingId}", NoBody.class)
          .id("deleteThing")
          .summary("Delete a thing")
          .path(THING_ID)
          .permission(MANAGE)
          .build();
  static final Operation<NoBody, Blob> BIG =
      Operation.get("/api/big", Blob.class).id("bigThing").summary("A large answer").permission(READ).build();
  // operations that break a tool rule
  static final Operation<NoBody, Blob> PUBLIC = Operation.get("/api/public", Blob.class).id("publicThing").build();
  static final Operation<NoBody, Blob> OPERATORS =
      Operation.get("/api/operators", Blob.class).id("operatorsThing").permission(READ).operatorsOnly().build();

  static List<McpTool> goodTools() {
    return List.of(
        McpTool.of(LIST, "list_things", "List the client's things, optionally by status and label."),
        McpTool.of(GET, "get_thing", "Read one thing by its id."),
        McpTool.of(CREATE, "create_thing", "Create a thing with a name.").writes(),
        McpTool.of(DELETE, "delete_thing", "Delete a thing. This cannot be undone.").destructive().idempotent(),
        McpTool.of(BIG, "big_thing", "Return a large answer."));
  }

  /**
   * What a handler saw of the request it was given.
   *
   * @param principal the context's principal
   * @param correlation the context's correlation id
   * @param query the raw query
   * @param auth the Authorization header
   */
  record Seen(String principal, String correlation, String query, String auth) {}

  /** The operations' handlers, and what the last one saw. */
  static final class Handlers {
    private volatile @Nullable Seen last;
    private final int big;

    Handlers(int big) {
      this.big = big;
    }

    @Nullable Seen saw() {
      return last;
    }

    private void note(Context cx, Request r) {
      String query = r.rawQuery();
      String auth = r.header("Authorization");
      last =
          new Seen(
              cx.findPrincipal().map(PrincipalId::value).orElse(""),
              cx.correlationId().value(),
              query == null ? "" : query,
              auth == null ? "" : auth);
    }

    void bind(Routes rt, @Nullable Middleware<Request, Response> listLimit, boolean odd) {
      RouteOptions listOptions = listLimit == null ? RouteOptions.none() : RouteOptions.none().with(listLimit);
      rt.bind(
          LIST,
          r -> {
            note(r.context(), r.raw());
            List<Thing> items = new ArrayList<>();
            int limit = r.query(LIMIT);
            for (int i = 0; i < Math.min(limit, 2); i++) {
              items.add(new Thing("th_" + (i + 1), String.join("+", r.query(LABELS)), List.of()));
            }
            return Outcome.ok(new ThingPage(items));
          },
          listOptions);
      rt.bind(
          GET,
          r -> {
            note(r.context(), r.raw());
            String id = r.path(THING_ID);
            return switch (id) {
              case "missing" -> Outcome.failed(404, "NOT_FOUND", "there is no such thing");
              case "broken" -> throw new IllegalStateException("the database said no: secret detail");
              default -> Outcome.ok(new Thing(id, "A thing", List.of(new Tag("blue"))));
            };
          });
      rt.bind(
          CREATE,
          r -> {
            note(r.context(), r.raw());
            return Outcome.ok(new Thing("th_new", r.body().name(), r.body().tags()));
          });
      rt.bind(
          DELETE,
          r -> {
            note(r.context(), r.raw());
            return Outcome.noContent();
          });
      rt.bind(
          BIG,
          r -> {
            note(r.context(), r.raw());
            return Outcome.ok(new Blob("x".repeat(big)));
          });
      if (odd) {
        rt.bind(PUBLIC, r -> Outcome.ok(new Blob("")));
        rt.bind(OPERATORS, r -> Outcome.ok(new Blob("")));
      }
    }
  }

  /** A context resolver for tests: a bearer token names a set of permissions. */
  static final Map<String, Set<String>> CALLERS =
      Map.of(
          "all", Set.of(DOOR, READ, MANAGE),
          "reader", Set.of(DOOR, READ),
          "nodoor", Set.of(READ, MANAGE));

  /**
   * The audiences the endpoint asked the resolver for, by resource: the endpoint must ask for the
   * canonical {@code mcp.public-url} (contract section 4.4).
   */
  static final Map<String, ResourceAudience> ASKED = new java.util.concurrent.ConcurrentHashMap<>();

  /**
   * The token {@code platform} stands for one issued for the platform rather than for the endpoint,
   * with the reader's permissions: accepted only while the transition allows it.
   */
  static final ResourceResolver RESOLVER =
      new ResourceResolver() {
        @Override
        public Context resolve(Request request) {
          String authorization = request.header("Authorization");
          Set<String> permissions = null;
          String token = "";
          if (authorization != null && authorization.startsWith("Bearer ")) {
            token = authorization.substring(7);
            permissions = CALLERS.get(token);
          }
          if (permissions == null) {
            throw new HttpException(401, "UNAUTHENTICATED", "authentication is required");
          }
          return Context.of(new ClientId("acme"))
              .withPrincipal(new PrincipalId("agent-" + token), PrincipalKind.SERVICE)
              .withPermissions(permissions);
        }

        @Override
        public Context resolveResource(Request request, ResourceAudience audience) {
          ASKED.put(audience.resource(), audience);
          if ("Bearer platform".equals(request.header("Authorization"))) {
            if (audience.issuerAllowedBy().isEmpty()) {
              throw new HttpException(401, "UNAUTHENTICATED", "authentication is required");
            }
            return Context.of(new ClientId("acme"))
                .withPrincipal(new PrincipalId("agent-platform"), PrincipalKind.SERVICE)
                .withPermissions(Set.of(DOOR, READ));
          }
          return resolve(request);
        }
      };

  /** Declares the operations on {@code app}. */
  static void declare(App app, boolean odd) {
    Declarer d = app.module("things");
    OpenApi.declare(d, LIST, GET, CREATE, DELETE, BIG);
    if (odd) {
      OpenApi.declare(d, PUBLIC, OPERATORS);
    }
  }
}
