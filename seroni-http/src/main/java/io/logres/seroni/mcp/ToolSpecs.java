package io.logres.seroni.mcp;

import io.logres.seroni.http.Operation;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Checks the declared tools together and describes each from the OpenAPI document of the declared
 * operations (MCP contract sections 2 and 2.1): its input schema from the path and query parameters
 * and the body, its output schema from the success response, every component they reach placed
 * under {@code $defs}.
 */
final class ToolSpecs {

  static final int MAX_TOOLS = 128;
  private static final String COMPONENTS = "#/components/schemas/";
  private static final String DEFS = "#/$defs/";

  private ToolSpecs() {}

  /**
   * One path or query parameter of a tool's operation.
   *
   * @param name its name, which is the argument's
   * @param inPath whether it is a path parameter
   * @param list whether its schema is an array
   */
  record Param(String name, boolean inPath, boolean list) {}

  /**
   * A tool as the endpoint serves it.
   *
   * @param tool the declared tool
   * @param permission its operation's permission
   * @param operationId its operation's id
   * @param params the path and query parameters, in the document's order
   * @param hasBody whether the operation takes a body
   * @param hasOutput whether the tool declares an output schema (its response is an object)
   * @param listed the tool as {@code tools/list} answers it; never changed after it is built
   */
  record Spec(
      McpTool tool,
      String permission,
      String operationId,
      List<Param> params,
      boolean hasBody,
      boolean hasOutput,
      ObjectNode listed) {}

  /**
   * The compiled tools, or what is wrong with them.
   *
   * @param specs the tools in the order declared; empty when there are problems
   * @param problems every problem found
   */
  record Compiled(List<Spec> specs, List<String> problems) {
    Compiled {
      specs = List.copyOf(specs);
      problems = List.copyOf(problems);
    }
  }

  /**
   * Checks the tools and describes them.
   *
   * @param tools the tools, in the order declared
   * @param declared the operations declared with {@code OpenApi.declare}
   * @param document the OpenAPI document of the declared operations, or null when it cannot be
   *     written
   * @param documentProblems why it cannot be written
   */
  static Compiled compile(
      List<McpTool> tools, List<Operation<?, ?>> declared, @Nullable String document, List<String> documentProblems) {
    List<String> problems = new ArrayList<>();
    for (McpTool t : tools) {
      if (!containsIdentity(declared, t.operation())) {
        Operation<?, ?> op = t.operation();
        problems.add(
            "tool '" + t.name() + "': its operation " + op.method() + " " + op.pattern()
                + " is not declared (OpenApi.declare)");
      }
    }
    if (!problems.isEmpty()) {
      return new Compiled(List.of(), problems);
    }
    if (document == null) {
      for (String p : documentProblems) {
        problems.add("the OpenAPI document the tools are described from cannot be written: " + p);
      }
      return new Compiled(List.of(), problems);
    }
    if (tools.size() > MAX_TOOLS) {
      problems.add(tools.size() + " tools are declared; at most " + MAX_TOOLS);
    }
    JsonNode doc;
    try {
      doc = JsonOut.MAPPER.readTree(document);
    } catch (JacksonException e) {
      problems.add("the OpenAPI document cannot be read: " + e.getOriginalMessage());
      return new Compiled(List.of(), problems);
    }
    Map<String, JsonNode> byId = new HashMap<>();
    for (JsonNode methods : doc.path("paths")) {
      for (JsonNode op : methods) {
        JsonNode id = op.get("operationId");
        if (id != null && id.isString()) {
          byId.put(id.asString(), op);
        }
      }
    }
    JsonNode components = doc.path("components").path("schemas");
    Set<String> names = new HashSet<>();
    Map<String, String> operations = new HashMap<>();
    List<Spec> out = new ArrayList<>();
    for (McpTool t : tools) {
      List<String> own = t.problems();
      if (!own.isEmpty()) {
        problems.addAll(own);
        continue;
      }
      String label = "tool '" + t.name() + "'";
      if (!names.add(t.name())) {
        problems.add("two tools are named '" + t.name() + "'");
        continue;
      }
      String id = String.valueOf(t.operation().id());
      String first = operations.putIfAbsent(id, t.name());
      if (first != null) {
        problems.add(label + " and tool '" + first + "' are over one operation, " + id);
        continue;
      }
      JsonNode op = byId.get(id);
      if (op == null) {
        problems.add(label + ": its operation " + id + " is not declared (OpenApi.declare)");
        continue;
      }
      List<String> mine = new ArrayList<>();
      Spec s = describe(t, op, components, mine);
      for (String p : mine) {
        problems.add(label + ": " + p);
      }
      if (s != null) {
        out.add(s);
      }
    }
    if (!problems.isEmpty()) {
      return new Compiled(List.of(), problems);
    }
    return new Compiled(out, List.of());
  }

  /** Builds one tool's schemas and its {@code tools/list} entry; null with problems added. */
  private static @Nullable Spec describe(McpTool t, JsonNode op, JsonNode components, List<String> problems) {
    boolean hasBody = op.has("requestBody");
    Set<String> seen = new HashSet<>();
    ObjectNode properties = JsonOut.object();
    List<String> required = new ArrayList<>();
    List<Param> params = new ArrayList<>();
    for (JsonNode p : op.path("parameters")) {
      String in = p.path("in").asString("");
      if (!in.equals("path") && !in.equals("query")) {
        continue;
      }
      String name = p.path("name").asString("");
      if (seen.contains(name)) {
        problems.add("a path and a query parameter are both named '" + name + "'");
        continue;
      }
      if (name.equals("body") && hasBody) {
        problems.add("a parameter is named 'body', which is the argument that holds the request body");
        continue;
      }
      seen.add(name);
      JsonNode schema = p.get("schema");
      if (schema == null || !schema.isObject()) {
        problems.add("parameter '" + name + "' has no schema in the document");
        continue;
      }
      boolean inPath = in.equals("path");
      params.add(new Param(name, inPath, "array".equals(type(schema))));
      properties.set(name, localRefs(schema));
      if (inPath || p.path("required").asBoolean(false)) {
        required.add(name);
      }
    }
    if (hasBody) {
      JsonNode body = op.path("requestBody").path("content").path("application/json").get("schema");
      if (body == null || !body.isObject()) {
        problems.add("the request body has no application/json schema in the document");
      } else {
        properties.set("body", localRefs(body));
        required.add("body");
      }
    }
    if (!problems.isEmpty()) {
      return null;
    }
    ObjectNode input = JsonOut.object();
    input.put("type", "object");
    input.set("properties", properties);
    if (!required.isEmpty()) {
      ArrayNode r = input.putArray("required");
      required.forEach(r::add);
    }
    input.put("additionalProperties", false);
    if (!addDefs(input, components, problems)) {
      return null;
    }

    ObjectNode output = null;
    JsonNode success = successSchema(op);
    if (success != null) {
      JsonNode root = localRefs(success);
      // a response that is a reference to a component is described by the component itself, so
      // that the schema's root says "type": "object" for clients of the older revisions
      String ref = soleRef(root);
      if (ref != null && components.get(ref) instanceof ObjectNode c) {
        root = localRefs(c);
      }
      if ("object".equals(type(root)) && root instanceof ObjectNode o) {
        if (!addDefs(o, components, problems)) {
          return null;
        }
        output = o;
      }
    }

    String title = op.path("summary").asString("");
    ObjectNode listed = JsonOut.object();
    listed.put("name", t.name());
    if (!title.isEmpty()) {
      listed.put("title", title);
    }
    listed.put("description", t.description());
    listed.set("inputSchema", input);
    if (output != null) {
      listed.set("outputSchema", output);
    }
    boolean readOnly = !t.marksWrites();
    ObjectNode hints = listed.putObject("annotations");
    hints.put("readOnlyHint", readOnly);
    hints.put("destructiveHint", t.marksDestructive());
    hints.put("idempotentHint", readOnly || t.marksIdempotent());
    hints.put("openWorldHint", false);
    return new Spec(
        t,
        String.valueOf(t.operation().permission()),
        String.valueOf(t.operation().id()),
        List.copyOf(params),
        hasBody,
        output != null,
        listed);
  }

  /** The schema of the operation's success response, when it has a body. */
  private static @Nullable JsonNode successSchema(JsonNode op) {
    for (String status : List.of("200", "201", "202")) {
      JsonNode r = op.path("responses").get(status);
      if (r == null) {
        continue;
      }
      JsonNode schema = r.path("content").path("application/json").get("schema");
      return schema != null && schema.isObject() ? schema : null;
    }
    return null;
  }

  /** The name of the component a schema that is only {@code {"$ref": "#/$defs/X"}} points at. */
  private static @Nullable String soleRef(JsonNode schema) {
    if (schema.size() != 1) {
      return null;
    }
    JsonNode ref = schema.get("$ref");
    if (ref == null || !ref.isString() || !ref.asString().startsWith(DEFS)) {
      return null;
    }
    return ref.asString().substring(DEFS.length());
  }

  /** A copy of the schema with every reference to a component pointed at the schema's {@code $defs}. */
  private static JsonNode localRefs(JsonNode schema) {
    JsonNode copy = schema.deepCopy();
    rewrite(copy);
    return copy;
  }

  private static void rewrite(JsonNode node) {
    if (node instanceof ObjectNode o) {
      JsonNode ref = o.get("$ref");
      if (ref != null && ref.isString() && ref.asString().startsWith(COMPONENTS)) {
        o.put("$ref", DEFS + ref.asString().substring(COMPONENTS.length()));
      }
      for (Map.Entry<String, JsonNode> e : o.properties()) {
        if (!e.getKey().equals("$ref")) {
          rewrite(e.getValue());
        }
      }
    } else if (node instanceof ArrayNode a) {
      for (JsonNode item : a) {
        rewrite(item);
      }
    }
  }

  /**
   * Adds to the object schema a {@code $defs} member holding every component it reaches, by name in
   * order; false with a problem when the document lacks one.
   */
  private static boolean addDefs(ObjectNode root, JsonNode components, List<String> problems) {
    Map<String, JsonNode> defs = new TreeMap<>();
    Deque<String> pending = new ArrayDeque<>(refsOf(root));
    while (!pending.isEmpty()) {
      String name = pending.removeFirst();
      if (defs.containsKey(name)) {
        continue;
      }
      JsonNode c = components.get(name);
      if (c == null || !c.isObject()) {
        problems.add("the document has no schema named '" + name + "'");
        return false;
      }
      JsonNode local = localRefs(c);
      defs.put(name, local);
      pending.addAll(refsOf(local));
    }
    if (!defs.isEmpty()) {
      ObjectNode d = root.putObject("$defs");
      defs.forEach(d::set);
    }
    return true;
  }

  /** The component names a schema refers to, in the order they appear. */
  private static List<String> refsOf(JsonNode node) {
    Map<String, Boolean> out = new LinkedHashMap<>();
    collect(node, out);
    return List.copyOf(out.keySet());
  }

  private static void collect(JsonNode node, Map<String, Boolean> out) {
    if (node instanceof ObjectNode o) {
      for (Map.Entry<String, JsonNode> e : o.properties()) {
        JsonNode v = e.getValue();
        if (e.getKey().equals("$ref") && v.isString() && v.asString().startsWith(DEFS)) {
          out.put(v.asString().substring(DEFS.length()), true);
        } else {
          collect(v, out);
        }
      }
    } else if (node instanceof ArrayNode a) {
      for (JsonNode item : a) {
        collect(item, out);
      }
    }
  }

  /** A schema's {@code type} when it is one string, else null. */
  private static @Nullable String type(JsonNode schema) {
    JsonNode t = schema.get("type");
    return t != null && t.isString() ? t.asString() : null;
  }

  /** The tools as {@code tools/list} answers them. */
  static ArrayNode array(List<Spec> specs) {
    ArrayNode out = JsonNodeFactory.instance.arrayNode();
    for (Spec s : specs) {
      out.add(s.listed());
    }
    return out;
  }

  /** What the {@code mcp-tools} command prints: every tool, as a caller holding every permission is listed them. */
  static String document(List<Spec> specs) {
    ObjectNode o = JsonOut.object();
    o.set("tools", array(specs));
    return JsonOut.indented(o);
  }

  private static boolean containsIdentity(List<Operation<?, ?>> list, Operation<?, ?> op) {
    for (Operation<?, ?> o : list) {
      if (o == op) {
        return true;
      }
    }
    return false;
  }
}
