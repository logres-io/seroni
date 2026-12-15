package io.logres.seroni.mcp;

import io.logres.seroni.http.Method;
import io.logres.seroni.http.Operation;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * A typed operation named as a tool of the MCP endpoint (MCP contract section 2): the operation, the
 * name an agent sees and a description written for a model. A tool over a {@code GET} operation is
 * read-only; over any other method it must be marked with {@link #writes()} or {@link
 * #destructive()}. The marks return a copy.
 *
 * <pre>{@code
 * McpTool.of(OrdersApi.GET, "get_order", "Read one order with its lines and its total, by the order's id.")
 * McpTool.of(OrdersApi.CANCEL, "cancel_order", "Cancel an open order, with a reason.").destructive()
 * }</pre>
 *
 * @param operation the typed operation, declared with {@code OpenApi.declare}
 * @param name what the agent sees: {@code [a-z][a-z0-9_]{0,63}}, unique in the application
 * @param description what the tool does, when to use it and what it returns; required, at most
 *     1,024 characters
 * @param marksWrites whether the tool changes data ({@link #writes()})
 * @param marksDestructive whether its effect cannot be undone by another tool ({@link
 *     #destructive()}); implies {@code marksWrites}
 * @param marksIdempotent whether calling it again with the same arguments changes nothing more
 *     ({@link #idempotent()})
 */
public record McpTool(
    Operation<?, ?> operation,
    String name,
    String description,
    boolean marksWrites,
    boolean marksDestructive,
    boolean marksIdempotent) {

  static final int MAX_DESCRIPTION = 1024;
  private static final Pattern NAME = Pattern.compile("[a-z][a-z0-9_]{0,63}");

  /** A destructive tool writes. */
  public McpTool {
    marksWrites = marksWrites || marksDestructive;
  }

  /**
   * Names a typed operation as a tool. The operation must name a permission, must not be for
   * operators only and must be declared with {@code OpenApi.declare}; the rules are checked at
   * start-up and by the {@code mcp-tools} command.
   *
   * @param operation the operation
   * @param name what the agent sees, {@code [a-z][a-z0-9_]{0,63}}
   * @param description written for a model: what it does, when to use it, what it returns
   * @return the tool, read-only
   */
  public static McpTool of(Operation<?, ?> operation, String name, String description) {
    return new McpTool(operation, name, description, false, false, false);
  }

  /**
   * Marks a tool that changes data. A tool over a method other than {@code GET} must say so.
   *
   * @return a copy marked as writing
   */
  public McpTool writes() {
    return new McpTool(operation, name, description, true, marksDestructive, marksIdempotent);
  }

  /**
   * Marks a tool whose effect cannot be undone by another tool (a delete, a cancellation). It
   * implies {@link #writes()}; a tool over a {@code DELETE} operation must be marked.
   *
   * @return a copy marked as destructive
   */
  public McpTool destructive() {
    return new McpTool(operation, name, description, true, true, marksIdempotent);
  }

  /**
   * Marks a writing tool that changes nothing more when it is called again with the same
   * arguments.
   *
   * @return a copy marked as idempotent
   */
  public McpTool idempotent() {
    return new McpTool(operation, name, description, marksWrites, marksDestructive, true);
  }

  /** The tool's own rules (contract section 2); the rules that need the other tools come later. */
  List<String> problems() {
    String label = "tool '" + name + "'";
    Operation<?, ?> op = operation;
    List<String> out = new ArrayList<>();
    if (!NAME.matcher(name).matches()) {
      out.add(label + ": the name must match [a-z][a-z0-9_]{0,63}");
    }
    if (description.isBlank()) {
      out.add(label + " needs a description, written for a model: what it does, when to use it, what it returns");
    } else if (description.length() > MAX_DESCRIPTION) {
      out.add(label + ": the description is longer than 1024 characters");
    }
    if (op.id() == null) {
      out.add(label + ": its operation " + op.method() + " " + op.pattern() + " has no id");
    }
    if (op.permission() == null) {
      out.add(label + ": its operation names no permission; an agent's reach is decided by roles");
    }
    if (op.operatorsOnly()) {
      out.add(label + ": an operators-only operation cannot be a tool");
    }
    Method method = op.method();
    if (method == Method.GET && marksWrites) {
      out.add(label + " is over a GET operation and cannot be marked as writing");
    } else if (method == Method.GET && marksIdempotent) {
      out.add(label + " is over a GET operation, which is read-only; idempotent() is for a writing tool");
    } else if (method == Method.DELETE && !marksDestructive) {
      out.add(label + " is over a DELETE operation and must be marked destructive()");
    } else if (method != Method.GET && !marksWrites) {
      out.add(
          label + " is over a " + method + " operation and must be marked writes() or destructive(); a tool is"
              + " read-only unless marked");
    }
    return out;
  }
}
