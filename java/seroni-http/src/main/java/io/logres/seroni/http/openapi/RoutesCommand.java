package io.logres.seroni.http.openapi;

import io.logres.seroni.core.DeclarationCommand;
import io.logres.seroni.core.Declarations;
import io.logres.seroni.http.Operation;
import java.io.PrintStream;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * {@code routes}: prints every typed operation declared through {@link OpenApi#declare} without
 * loading configuration or starting the server.
 */
final class RoutesCommand implements DeclarationCommand {

  @Override
  public String name() {
    return "routes";
  }

  @Override
  public String description() {
    return "Print every declared typed HTTP operation (method, path, id, permission, operators-only).";
  }

  @Override
  public int run(Declarations declarations, List<String> args, PrintStream out) {
    List<Operation<?, ?>> ops = new ArrayList<>();
    for (Contribution c : declarations.contributions(Contribution.class)) {
      if (c instanceof Contribution.Operations o) {
        ops.addAll(o.operations());
      }
    }
    ops.sort(
        Comparator.comparing((Operation<?, ?> o) -> o.pattern())
            .thenComparing(o -> o.method().name()));
    out.printf("%-8s %-38s %-26s %-34s %s%n", "METHOD", "PATTERN", "ID", "PERMISSION", "OPERATORS_ONLY");
    for (Operation<?, ?> op : ops) {
      String id = op.id() == null || op.id().isEmpty() ? "-" : op.id();
      String perm = op.permission() == null || op.permission().isEmpty() ? "-" : op.permission();
      out.printf("%-8s %-38s %-26s %-34s %s%n", op.method().name(), op.pattern(), id, perm, op.operatorsOnly());
    }
    return 0;
  }
}
