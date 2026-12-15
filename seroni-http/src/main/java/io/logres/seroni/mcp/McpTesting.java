package io.logres.seroni.mcp;

import io.logres.seroni.core.Declarations;
import io.logres.seroni.core.App;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * Keeps the committed tool list current (MCP contract section 7): a unit test lists the tools from
 * the application's modules, with no configuration and no database, as the {@code mcp-tools}
 * command does, and fails when the committed file differs. A new tool, or a changed field an agent
 * sends, then shows up in review as a change to that file.
 *
 * <pre>{@code
 * @Test
 * void theCommittedToolListIsCurrent() {
 *   McpTesting.assertCommitted(MyApp.builder(), Path.of("web/mcp-tools.json"));
 * }
 * }</pre>
 *
 * <p>Run the test with {@code -Dmcp.update=true} to write the file instead, then review the diff
 * and commit it.
 */
public final class McpTesting {

  private McpTesting() {}

  /** The tool list declared on {@code app}, as {@code mcp-tools} prints it. */
  public static String toolsDocument(App app) {
    return toolsDocument(app.declarations());
  }

  /** The tool list in {@code declarations}, as {@code mcp-tools} prints it. */
  public static String toolsDocument(Declarations declarations) {
    ToolSpecs.Compiled compiled = Mcp.compiled(declarations);
    if (!compiled.problems().isEmpty()) {
      throw new AssertionError("the tools cannot be listed:\n  - " + String.join("\n  - ", compiled.problems()));
    }
    return ToolSpecs.document(compiled.specs());
  }

  /** Fails unless the committed tool list equals the one declared on {@code app}. */
  public static void assertCommitted(App app, Path committed) {
    assertCommitted(app.declarations(), committed);
  }

  /** Fails unless the committed tool list equals the one in {@code declarations}. */
  public static void assertCommitted(Declarations declarations, Path committed) {
    String json = toolsDocument(declarations);
    try {
      if (Boolean.getBoolean("mcp.update")) {
        Path parent = committed.toAbsolutePath().getParent();
        if (parent != null) {
          Files.createDirectories(parent);
        }
        Files.writeString(committed, json, StandardCharsets.UTF_8);
        return;
      }
      if (!Files.exists(committed)) {
        throw new AssertionError(
            committed + " does not exist; write it with the mcp-tools command (java -jar app.jar mcp-tools --out "
                + committed + ") or run this test with -Dmcp.update=true, then commit it");
      }
      String current = Files.readString(committed, StandardCharsets.UTF_8);
      if (!current.equals(json)) {
        throw new AssertionError(
            committed + " is stale: the tools or their operations changed and the list was not regenerated (run with"
                + " -Dmcp.update=true or the mcp-tools command, then commit)\n" + firstDifference(current, json));
      }
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static String firstDifference(String committed, String generated) {
    String[] a = committed.split("\n", -1);
    String[] b = generated.split("\n", -1);
    for (int i = 0; i < Math.max(a.length, b.length); i++) {
      String x = i < a.length ? a[i] : "(end of file)";
      String y = i < b.length ? b[i] : "(end of file)";
      if (!x.equals(y)) {
        return "line " + (i + 1) + ":\n- " + x + "\n+ " + y;
      }
    }
    return "";
  }
}
