package io.logres.seroni.errorprone;

import static com.google.errorprone.BugPattern.SeverityLevel.ERROR;
import static com.google.errorprone.matchers.method.MethodMatchers.instanceMethod;

import com.google.errorprone.BugPattern;
import com.google.errorprone.VisitorState;
import com.google.errorprone.bugpatterns.BugChecker;
import com.google.errorprone.bugpatterns.BugChecker.MethodInvocationTreeMatcher;
import com.google.errorprone.matchers.Description;
import com.google.errorprone.matchers.Matcher;
import com.google.errorprone.suppliers.Suppliers;
import com.google.errorprone.util.ASTHelpers;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.LambdaExpressionTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.Tree;
import com.sun.source.util.TreePath;
import com.sun.tools.javac.code.Type;
import java.util.Locale;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * Compile-time guardrail (Go {@code fwvet/writeboundary} equivalent): forbids direct JDBC write
 * statements inside HTTP route handlers ({@code Routes.bind/get/post/put/patch/delete}) and inside
 * {@code UseCase.execute}/{@code LoadedUseCase.load} outside a {@code ModuleStep.statement}.
 */
@BugPattern(
    summary = "Direct SQL writes are forbidden inside HTTP handlers and UseCase execute/load; mutate state through a UseCase Plan or Repository",
    severity = ERROR)
public final class WriteBoundary extends BugChecker implements MethodInvocationTreeMatcher {

  private static final long serialVersionUID = 1L;

  private static final Set<String> MUTATING_KEYWORDS =
      Set.of("INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "CREATE", "ALTER", "DROP");

  private static final Matcher<ExpressionTree> JDBC_UPDATE =
      instanceMethod()
          .onDescendantOf("java.sql.Statement")
          .namedAnyOf("executeUpdate", "executeLargeUpdate", "executeBatch", "executeLargeBatch");

  private static final Matcher<ExpressionTree> JDBC_SQL_CALL =
      com.google.errorprone.matchers.Matchers.anyOf(
          instanceMethod().onDescendantOf("java.sql.Connection").named("prepareStatement"),
          instanceMethod().onDescendantOf("java.sql.Statement").named("execute"));

  private static final Matcher<ExpressionTree> ROUTE_REGISTRATION =
      instanceMethod()
          .onExactClass("io.logres.seroni.http.Routes")
          .namedAnyOf("bind", "get", "post", "put", "patch", "delete", "handle");

  private static final Matcher<ExpressionTree> MODULE_STEP_STATEMENT =
      com.google.errorprone.matchers.method.MethodMatchers.staticMethod()
          .onClass("io.logres.seroni.usecase.ModuleStep")
          .named("statement");

  @Override
  public Description matchMethodInvocation(MethodInvocationTree tree, VisitorState state) {
    boolean isWrite = JDBC_UPDATE.matches(tree, state);
    if (!isWrite && JDBC_SQL_CALL.matches(tree, state) && !tree.getArguments().isEmpty()) {
      Object raw = ASTHelpers.constValue(tree.getArguments().get(0));
      if (raw instanceof String sql && isMutatingSql(sql)) {
        isWrite = true;
      }
    }
    if (!isWrite) {
      return Description.NO_MATCH;
    }

    String boundary = enclosingForbiddenBoundary(state);
    if (boundary == null) {
      return Description.NO_MATCH;
    }
    return buildDescription(tree)
        .setMessage(
            "Direct SQL write inside "
                + boundary
                + "; route mutations through UseCases.run(...) and Plan/Repository")
        .build();
  }

  private static final com.google.errorprone.suppliers.Supplier<Type> USE_CASE_TYPE =
      Suppliers.typeFromString("io.logres.seroni.usecase.UseCase");

  private static @Nullable String enclosingForbiddenBoundary(VisitorState state) {
    TreePath path = state.getPath();
    boolean insideLambdaOrAnon = false;
    for (TreePath p = path.getParentPath(); p != null; p = p.getParentPath()) {
      Tree leaf = p.getLeaf();
      if (leaf instanceof MethodInvocationTree call) {
        if (MODULE_STEP_STATEMENT.matches(call, state)) {
          return null;
        }
        if (insideLambdaOrAnon && ROUTE_REGISTRATION.matches(call, state)) {
          return "HTTP route handler";
        }
      }
      if (leaf instanceof LambdaExpressionTree) {
        insideLambdaOrAnon = true;
      }
      if (leaf instanceof MethodTree method) {
        String name = method.getName().toString();
        if ("execute".equals(name) || "load".equals(name)) {
          TreePath clsPath = p.getParentPath();
          if (clsPath != null && clsPath.getLeaf() instanceof ClassTree cls) {
            Type t = ASTHelpers.getType(cls);
            Type uc = USE_CASE_TYPE.get(state);
            if (t != null && uc != null && ASTHelpers.isSubtype(t, uc, state)) {
              return "UseCase." + name + "(...)";
            }
          }
        }
      }
    }
    return null;
  }

  private static boolean isMutatingSql(String sql) {
    int i = 0;
    int len = sql.length();
    while (i < len) {
      char c = sql.charAt(i);
      if (Character.isWhitespace(c)) {
        i++;
      } else if (c == '-' && i + 1 < len && sql.charAt(i + 1) == '-') {
        int nl = sql.indexOf('\n', i + 2);
        i = nl < 0 ? len : nl + 1;
      } else if (c == '/' && i + 1 < len && sql.charAt(i + 1) == '*') {
        int end = sql.indexOf("*/", i + 2);
        i = end < 0 ? len : end + 2;
      } else {
        break;
      }
    }
    int start = i;
    while (i < len && Character.isLetter(sql.charAt(i))) {
      i++;
    }
    if (i == start) {
      return false;
    }
    return MUTATING_KEYWORDS.contains(sql.substring(start, i).toUpperCase(Locale.ROOT));
  }
}
