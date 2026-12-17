package io.logres.seroni.errorprone;

import static com.google.errorprone.BugPattern.SeverityLevel.ERROR;
import static com.google.errorprone.matchers.method.MethodMatchers.instanceMethod;

import com.google.errorprone.BugPattern;
import com.google.errorprone.VisitorState;
import com.google.errorprone.bugpatterns.BugChecker;
import com.google.errorprone.bugpatterns.BugChecker.MethodInvocationTreeMatcher;
import com.google.errorprone.matchers.Description;
import com.google.errorprone.matchers.Matcher;
import com.google.errorprone.util.ASTHelpers;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.MemberReferenceTree;
import com.sun.source.tree.MethodInvocationTree;
import java.util.List;

/**
 * Compile-time check verifying that the field-name string literal in {@code Validator.field("foo",
 * Bar::foo, ...)} and {@code Validator.nested("foo", Bar::foo, ...)} matches the method reference's
 * name, preventing copy-paste drift between JSON field names and getters.
 */
@BugPattern(
    summary = "Validator.field/nested name literal must match the referenced getter method name",
    severity = ERROR)
public final class ValidatorFieldName extends BugChecker implements MethodInvocationTreeMatcher {

  private static final long serialVersionUID = 1L;

  private static final Matcher<ExpressionTree> VALIDATOR_FIELD =
      instanceMethod()
          .onExactClass("io.logres.seroni.validate.Validator")
          .namedAnyOf("field", "nested");

  @Override
  public Description matchMethodInvocation(MethodInvocationTree tree, VisitorState state) {
    if (!VALIDATOR_FIELD.matches(tree, state)) {
      return Description.NO_MATCH;
    }
    List<? extends ExpressionTree> args = tree.getArguments();
    if (args.size() < 2) {
      return Description.NO_MATCH;
    }
    Object rawName = ASTHelpers.constValue(args.get(0));
    if (!(rawName instanceof String fieldName)) {
      return Description.NO_MATCH;
    }
    ExpressionTree getter = args.get(1);
    if (!(getter instanceof MemberReferenceTree ref)) {
      return Description.NO_MATCH;
    }
    String methodName = ref.getName().toString();
    if (matches(fieldName, methodName)) {
      return Description.NO_MATCH;
    }
    String suggested = expectedFieldName(methodName);
    return buildDescription(args.get(0))
        .setMessage(
            "Validator field name \""
                + fieldName
                + "\" does not match getter reference ::"
                + methodName
                + " (expected \""
                + suggested
                + "\")")
        .build();
  }

  private static boolean matches(String fieldName, String methodName) {
    if (fieldName.equals(methodName)) {
      return true;
    }
    return fieldName.equals(expectedFieldName(methodName));
  }

  private static String expectedFieldName(String methodName) {
    if (methodName.length() > 3
        && methodName.startsWith("get")
        && Character.isUpperCase(methodName.charAt(3))) {
      return Character.toLowerCase(methodName.charAt(3)) + methodName.substring(4);
    }
    if (methodName.length() > 2
        && methodName.startsWith("is")
        && Character.isUpperCase(methodName.charAt(2))) {
      return Character.toLowerCase(methodName.charAt(2)) + methodName.substring(3);
    }
    return methodName;
  }
}
