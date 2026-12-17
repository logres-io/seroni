package io.logres.seroni.http.openapi;

import io.logres.seroni.core.Declarer;
import io.logres.seroni.http.Json;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.TypeRef;
import java.util.List;
import java.util.function.Consumer;
import tools.jackson.databind.JsonNode;

/** Small helpers for emitter tests: one-operation documents, parsed. */
final class Docs {

  private Docs() {}

  static Operation<NoBody, ?> getting(Class<?> response) {
    return Operation.get("/x", response).id("getX").build();
  }

  static <R> Operation<NoBody, R> getting(TypeRef<R> response) {
    return Operation.get("/x", response).id("getX").build();
  }

  /** A declare hook with info, the given operations and the session and bearer schemes. */
  static Consumer<Declarer> app(Operation<?, ?>... operations) {
    return app(x -> {}, operations);
  }

  static Consumer<Declarer> app(Consumer<Declarer> more, Operation<?, ?>... operations) {
    return a -> {
      OpenApi.info(a, "test", "1");
      OpenApi.declare(a, operations);
      OpenApi.securityScheme(a, "session", SecurityScheme.cookie("__Host-fw_session"));
      OpenApi.securityScheme(a, "bearer", SecurityScheme.bearer("JWT"));
      more.accept(a);
    };
  }

  static JsonNode doc(Consumer<Declarer> register) {
    return Json.mapper().readTree(OpenApiFixture.json(register));
  }

  static JsonNode doc(Operation<?, ?>... operations) {
    return doc(app(operations));
  }

  static JsonNode schema(JsonNode doc, String component) {
    JsonNode s = doc.path("components").path("schemas").path(component);
    if (s.isMissingNode()) {
      throw new AssertionError("no component " + component + " in " + doc.path("components").path("schemas").propertyNames());
    }
    return s;
  }

  static List<String> problems(Operation<?, ?>... operations) {
    return OpenApiFixture.problems(app(operations));
  }

  static List<String> problems(Consumer<Declarer> more, Operation<?, ?>... operations) {
    return OpenApiFixture.problems(app(more, operations));
  }

  static String compact(JsonNode node) {
    return node.toString();
  }
}
