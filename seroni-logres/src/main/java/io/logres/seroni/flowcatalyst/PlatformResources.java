package io.logres.seroni.flowcatalyst;

import io.logres.seroni.config.Config;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.mcp.Mcp;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * The platform half of the MCP endpoint's declaration (MCP contract section 4.5): while {@code
 * mcp.enabled} is true, the definition sync sends the endpoint as the application's protected
 * resource, {@code POST /api/applications/{application}/resources/sync} with {@code {uri: the
 * canonical mcp.public-url, name: "{application} tools"}}, as the category {@link
 * DefinitionSync.Category#RESOURCES}, last. The platform then issues an agent a token for the
 * endpoint (RFC 8707 {@code resource}, {@code aud} the endpoint), the only token the endpoint
 * accepts.
 *
 * <pre>{@code
 * Mcp.declare(fw, APPLICATION, PlatformResources.sync());
 * }</pre>
 *
 * <p>The platform takes the payload as the set (a resource of the application that is not listed is
 * deleted), so nothing is sent while the endpoint is disabled: a process that does not serve it
 * never withdraws the resource another serves. {@code framework-mcp} is an optional dependency of
 * this module.
 */
public final class PlatformResources {

  // the platform's refusals of a resource that the sync explains
  private static final String TAKEN = "RESOURCE_TAKEN";
  private static final String RESERVED = "RESOURCE_RESERVED";
  private static final String INVALID = "RESOURCE_URI_INVALID";

  private PlatformResources() {}

  /** Contributes the MCP endpoint resource for platform definition sync during linear declaration. */
  public static void declare(Declarer declarer, ApplicationCode application) {
    declarer.contribute(ResourceSource.class, new ResourceSource(application));
  }

  /**
   * The sync for {@link Mcp#declare(io.logres.seroni.core.App, ApplicationCode, Mcp.Sync)}.
   *
   * @return the sync
   */
  public static Mcp.Sync sync() {
    return PlatformResources::declare;
  }

  /**
   * The MCP module's declaration, as the sync finds it: the application its endpoint serves.
   *
   * @param application the application's code given to the MCP module
   */
  record ResourceSource(ApplicationCode application) {}

  /** Syncs the endpoint as {@link DefinitionSync.Category#RESOURCES}. */
  static CategoryResult syncCategory(PlatformClient client, Config config, ResourceSource source, DefinitionSync.Mode mode) {
    Mcp.Resource resource;
    switch (Mcp.protectedResource(config, source.application())) {
      case Mcp.Off off -> {
        return result(CategoryResult.Outcome.SKIPPED, 0, List.of(), null);
      }
      case Mcp.Invalid invalid -> {
        return result(
            CategoryResult.Outcome.FAILED, 0, List.of(), "the MCP endpoint cannot be declared as a resource: " + invalid.problem());
      }
      case Mcp.Resource r -> resource = r;
    }
    if (mode == DefinitionSync.Mode.DRY_RUN) {
      return result(CategoryResult.Outcome.WOULD_SYNC, 1, List.of(resource.uri()), null);
    }
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("uri", resource.uri());
    item.put("name", resource.name());
    try {
      JsonNode out = client.http().call("POST", client.appPath() + "/resources/sync", Map.of(), Map.of("resources", List.of(item)));
      List<String> synced = new ArrayList<>();
      JsonNode sc = out.get("syncedCodes");
      if (sc != null && sc.isArray()) {
        for (JsonNode n : sc) {
          if (n.isString()) {
            synced.add(n.asString());
          }
        }
      }
      return new CategoryResult(
          DefinitionSync.Category.RESOURCES,
          CategoryResult.Outcome.SYNCED,
          1,
          out.path("created").asInt(0),
          out.path("updated").asInt(0),
          out.path("deleted").asInt(0),
          synced.isEmpty() ? List.of(resource.uri()) : synced,
          null);
    } catch (PlatformException e) {
      return result(CategoryResult.Outcome.FAILED, 1, List.of(), refusal(resource.uri(), e));
    } catch (RuntimeException e) {
      String msg = e.getMessage();
      return result(CategoryResult.Outcome.FAILED, 1, List.of(), msg == null ? e.getClass().getSimpleName() : msg);
    }
  }

  private static CategoryResult result(CategoryResult.Outcome outcome, int sent, List<String> codes, @Nullable String message) {
    return new CategoryResult(DefinitionSync.Category.RESOURCES, outcome, sent, 0, 0, 0, codes, message);
  }

  /** Why the platform refused the endpoint's resource, and what to do. */
  static String refusal(String uri, PlatformException e) {
    String server = e.serverMessage();
    String said = server == null || server.isEmpty() ? "" : " (the platform says: " + server + ")";
    String code = e.code();
    String prefix = "the platform refused the MCP endpoint " + uri + " as a resource: ";
    if (TAKEN.equals(code)) {
      return prefix
          + "RESOURCE_TAKEN, another application holds it"
          + said
          + ". Set mcp.public-url to this application's own address, or have an operator resolve it; until then agents cannot get a token for the endpoint";
    }
    if (RESERVED.equals(code)) {
      return prefix + "RESOURCE_RESERVED, it is on the platform's own origin" + said + ". Serve the endpoint at this application's own address (mcp.public-url)";
    }
    if (INVALID.equals(code)) {
      return prefix + "RESOURCE_URI_INVALID" + said;
    }
    String msg = e.getMessage();
    return (msg == null ? "the platform refused the resources sync" : msg) + said;
  }
}
