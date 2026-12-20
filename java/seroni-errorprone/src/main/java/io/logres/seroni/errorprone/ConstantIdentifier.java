package io.logres.seroni.errorprone;

import static com.google.errorprone.BugPattern.SeverityLevel.ERROR;
import static com.google.errorprone.matchers.method.MethodMatchers.instanceMethod;
import static com.google.errorprone.matchers.method.MethodMatchers.staticMethod;

import com.google.errorprone.BugPattern;
import com.google.errorprone.VisitorState;
import com.google.errorprone.bugpatterns.BugChecker;
import com.google.errorprone.bugpatterns.BugChecker.MethodInvocationTreeMatcher;
import com.google.errorprone.bugpatterns.BugChecker.NewClassTreeMatcher;
import com.google.errorprone.matchers.Description;
import com.google.errorprone.matchers.Matcher;
import com.google.errorprone.util.ASTHelpers;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.NewClassTree;
import com.sun.tools.javac.code.Type;
import java.util.regex.Pattern;

/**
 * Compile-time guardrail (Go {@code fwvet/mustliteral} equivalent): validates compile-time string
 * literals passed to {@code ApplicationCode}, {@code Setting.*}, and {@code App.create}/{@code
 * App.module} against their exact format rules.
 */
@BugPattern(
    summary = "Framework identifier or setting key literal violates its format contract",
    severity = ERROR)
public final class ConstantIdentifier extends BugChecker
    implements MethodInvocationTreeMatcher, NewClassTreeMatcher {

  private static final long serialVersionUID = 1L;

  private static final Pattern SLUG = Pattern.compile("[a-z][a-z0-9-]*");
  private static final Pattern SETTING_KEY =
      Pattern.compile("[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)*");

  private static final Pattern JOB_TYPE_CODE =
      Pattern.compile("(?=.{1,255}$)[a-z][a-z0-9-]*(:[A-Za-z0-9._-]+)+");

  private static final Matcher<ExpressionTree> JOB_TYPE_CALL =
      staticMethod().onClass("io.logres.seroni.usecase.JobType").named("of");

  private static final Matcher<ExpressionTree> SLUG_CALL =
      com.google.errorprone.matchers.Matchers.anyOf(
          staticMethod().onClass("io.logres.seroni.core.App").named("create"),
          instanceMethod().onExactClass("io.logres.seroni.core.App").named("module"));

  private static final Matcher<ExpressionTree> SETTING_CALL =
      staticMethod()
          .onClass("io.logres.seroni.config.Setting")
          .namedAnyOf(
              "string", "integer", "longValue", "bool", "duration", "secret", "uri", "stringList",
              "enumOf");

  @Override
  public Description matchNewClass(NewClassTree tree, VisitorState state) {
    Type type = ASTHelpers.getType(tree);
    if (type == null
        || !"io.logres.seroni.context.ApplicationCode"
            .equals(type.tsym.getQualifiedName().toString())
        || tree.getArguments().isEmpty()) {
      return Description.NO_MATCH;
    }
    return checkPattern(tree.getArguments().get(0), SLUG, "ApplicationCode", "[a-z][a-z0-9-]*");
  }

  @Override
  public Description matchMethodInvocation(MethodInvocationTree tree, VisitorState state) {
    if (tree.getArguments().isEmpty()) {
      return Description.NO_MATCH;
    }
    if (SLUG_CALL.matches(tree, state)) {
      return checkPattern(tree.getArguments().get(0), SLUG, "identifier", "[a-z][a-z0-9-]*");
    }
    if (JOB_TYPE_CALL.matches(tree, state)) {
      return checkPattern(
          tree.getArguments().get(0),
          JOB_TYPE_CODE,
          "JobType code",
          "{application}:{name}, [a-z][a-z0-9-]* then ':'-separated [A-Za-z0-9._-]+ segments, at most"
              + " 255 characters");
    }
    if (SETTING_CALL.matches(tree, state)) {
      return checkPattern(
          tree.getArguments().get(0),
          SETTING_KEY,
          "Setting key",
          "[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)*");
    }
    return Description.NO_MATCH;
  }

  private Description checkPattern(
      ExpressionTree arg, Pattern pattern, String label, String expected) {
    Object raw = ASTHelpers.constValue(arg);
    if (!(raw instanceof String value) || pattern.matcher(value).matches()) {
      return Description.NO_MATCH;
    }
    return buildDescription(arg)
        .setMessage(label + " literal \"" + value + "\" must match " + expected)
        .build();
  }
}
