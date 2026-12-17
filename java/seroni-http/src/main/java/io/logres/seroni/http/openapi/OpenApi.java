package io.logres.seroni.http.openapi;

import io.logres.seroni.core.Boot;
import io.logres.seroni.core.DeclarationCommand;
import io.logres.seroni.core.Declarations;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.http.Operation;
import java.util.ArrayList;
import java.util.List;

/**
 * Declares typed operations and what the OpenAPI document needs about them during linear
 * declaration (OpenAPI contract section 3), so the document is written without configuration, a
 * service or a database. Operations are bound to handlers during build with {@code Routes.bind}.
 *
 * <pre>{@code
 * Declarer d = app.module("orders");
 * OpenApi.declare(d, LIST, READ, PLACE);
 * OpenApi.info(d, "orders-demo", "1");   // once per application
 * }</pre>
 */
public final class OpenApi {

  private OpenApi() {}

  /**
   * Declares operations. Each must then be bound exactly once with {@code Routes.bind}.
   *
   * @param d the module declarer
   * @param operations the operations
   */
  public static void declare(Declarer d, Operation<?, ?>... operations) {
    d.contribute(Contribution.class, new Contribution.Operations(d.moduleId(), List.of(operations)));
  }

  /**
   * The document's title and version; once per application (a missing or a second one is a dump
   * problem).
   *
   * @param d the module declarer
   * @param title the title, for example the application code
   * @param version the API version
   */
  public static void info(Declarer d, String title, String version) {
    d.contribute(Contribution.class, new Contribution.Info(d.moduleId(), title, version));
  }

  /**
   * Gives a type its schema instead of the type walk's. A union ({@link Schema#oneOf}) becomes a
   * component under the type's name; any other schema (an application value type such as {@code
   * Money}) is written inline wherever the type appears. Jackson annotations on a registered type
   * are not checked: the schema is the application's word for what Jackson writes.
   *
   * @param d the module declarer
   * @param type the type
   * @param schema its schema
   */
  public static void schema(Declarer d, Class<?> type, Schema schema) {
    d.contribute(Contribution.class, new Contribution.TypeSchema(d.moduleId(), type, schema));
  }

  /**
   * Gives a record, enum or sealed interface another component name, to resolve two types that
   * produce one name.
   *
   * @param d the module declarer
   * @param type the type
   * @param name the component name
   */
  public static void name(Declarer d, Class<?> type, String name) {
    d.contribute(Contribution.class, new Contribution.TypeName(d.moduleId(), type, name));
  }

  /**
   * Replaces the schema of one record component (whether it is required still follows {@code
   * @Nullable}), for example a property whose value is fixed: {@code Schema.bool().constant(true)}.
   *
   * @param d the module declarer
   * @param record the record class
   * @param component the record component's name
   * @param schema its schema
   */
  public static void property(Declarer d, Class<? extends Record> record, String component, Schema schema) {
    d.contribute(Contribution.class, new Contribution.PropertySchema(d.moduleId(), record, component, schema));
  }

  /**
   * Contributes a security scheme: called by the module that resolves the {@code Context}
   * ({@code framework-auth} contributes {@code session} and {@code bearer}; an application with its
   * own resolver contributes its own).
   *
   * @param d the module declarer
   * @param name the scheme name, {@code [A-Za-z][A-Za-z0-9_-]*}
   * @param scheme the scheme
   */
  public static void securityScheme(Declarer d, String name, SecurityScheme scheme) {
    d.contribute(Contribution.class, new Contribution.Security(d.moduleId(), name, scheme));
  }

  /** The operations declared on the application, from {@link Boot}. */
  public static List<Operation<?, ?>> operations(Boot boot) {
    return operations(boot.contributions(Contribution.class));
  }

  /**
   * The operations modules declared.
   *
   * @param declarations the declarations
   * @return the operations, in registration order
   */
  public static List<Operation<?, ?>> operations(Declarations declarations) {
    return operations(declarations.contributions(Contribution.class));
  }

  private static List<Operation<?, ?>> operations(List<Contribution> all) {
    List<Operation<?, ?>> out = new ArrayList<>();
    for (Contribution c : all) {
      if (c instanceof Contribution.Operations ops) {
        out.addAll(ops.operations());
      }
    }
    return List.copyOf(out);
  }

  /**
   * The {@code openapi} declaration-phase command: {@code java -jar app.jar openapi} writes the
   * document to standard output, {@code openapi --out web/openapi.json} to a file; every problem is
   * printed and the exit code is 1. The HTTP module claims it.
   *
   * @return the command
   */
  public static DeclarationCommand command() {
    return new OpenApiCommand();
  }

  /**
   * The {@code routes} declaration-phase command: prints every declared typed operation without
   * loading configuration or starting the server.
   *
   * @return the command
   */
  public static DeclarationCommand routesCommand() {
    return new RoutesCommand();
  }

  /**
   * The start-up check (fulfil-go issue 14): builds the document from what the modules declared and
   * returns its problems, so a type the document cannot describe (an {@code Optional} or {@code
   * Object} component, a raw or wildcard type, an array other than {@code byte[]}, two types with
   * one component name...) fails start-up instead of only the {@code openapi} command. A missing
   * {@code OpenApi.info} and a missing security scheme are not checked here; the command and {@link
   * OpenApiTesting} report them. The HTTP server runs it before it opens the port.
   *
   * @param boot the boot context
   * @return every problem, or empty when no operation is declared or the document builds
   */
  public static List<String> check(Boot boot) {
    return checkContributions(boot.contributions(Contribution.class));
  }

  private static List<String> checkContributions(List<Contribution> all) {
    if (operations(all).isEmpty()) {
      return List.of();
    }
    return switch (Emitter.emit(all, true)) {
      case OpenApiDocument.Refused refused -> refused.problems();
      case OpenApiDocument.Written written -> List.of();
    };
  }

  /**
   * The document of the declared operations as the start-up check builds it: without a title (when
   * {@link #info} was not given) and without requiring a security scheme. For an adapter that reads
   * the operations' schemas from it (the MCP adapter describes its tools from it).
   *
   * @param declarations what the modules declared
   * @return the document text or the problems
   */
  public static OpenApiDocument operationsDocument(Declarations declarations) {
    return Emitter.emit(declarations.contributions(Contribution.class), true);
  }

  /** {@link #operationsDocument(Declarations)} from {@link Boot}. */
  public static OpenApiDocument operationsDocument(Boot boot) {
    return Emitter.emit(boot.contributions(Contribution.class), true);
  }

  /**
   * Writes the document from the declarations, or lists every problem.
   *
   * @param declarations what the modules declared
   * @return the document text or the problems
   */
  public static OpenApiDocument document(Declarations declarations) {
    return Emitter.emit(declarations.contributions(Contribution.class));
  }
}
