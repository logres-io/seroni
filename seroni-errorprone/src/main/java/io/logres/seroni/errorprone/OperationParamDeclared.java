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
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.VariableTree;
import com.sun.source.util.TreeScanner;
import com.sun.source.util.Trees;
import com.sun.tools.javac.code.Symbol;
import com.sun.tools.javac.processing.JavacProcessingEnvironment;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * Compile-time guardrail (Go {@code fwvet/opparams} equivalent): inside {@code routes.bind(OP, r ->
 * ...)}, verifies that every {@code r.path(PARAM)} and {@code r.query(PARAM)} read refers to a
 * parameter actually declared on {@code OP}.
 */
@BugPattern(
    summary = "OperationRequest.path/query parameter must be declared on the bound Operation",
    severity = ERROR)
public final class OperationParamDeclared extends BugChecker
    implements MethodInvocationTreeMatcher {

  private static final long serialVersionUID = 1L;

  private static final Matcher<ExpressionTree> ROUTES_BIND =
      instanceMethod().onExactClass("io.logres.seroni.http.Routes").named("bind");

  private static final Matcher<ExpressionTree> OP_REQ_PARAM =
      instanceMethod()
          .onExactClass("io.logres.seroni.http.OperationRequest")
          .namedAnyOf("path", "query");

  @Override
  public Description matchMethodInvocation(MethodInvocationTree tree, VisitorState state) {
    if (!ROUTES_BIND.matches(tree, state)) {
      return Description.NO_MATCH;
    }
    List<? extends ExpressionTree> args = tree.getArguments();
    if (args.size() < 2) {
      return Description.NO_MATCH;
    }
    ExpressionTree opExpr = resolveOperationInitializer(args.get(0), state);
    if (opExpr == null) {
      return Description.NO_MATCH;
    }
    Set<Symbol> declaredParams = extractDeclaredParams(opExpr);
    if (declaredParams == null) {
      return Description.NO_MATCH;
    }

    ExpressionTree handler = args.get(1);
    new TreeScanner<Void, Void>() {
      @Override
      public Void visitMethodInvocation(MethodInvocationTree node, Void unused) {
        if (OP_REQ_PARAM.matches(node, state) && !node.getArguments().isEmpty()) {
          ExpressionTree paramArg = node.getArguments().get(0);
          Symbol sym = ASTHelpers.getSymbol(paramArg);
          if (sym != null && !declaredParams.contains(sym)) {
            state.reportMatch(
                buildDescription(paramArg)
                    .setMessage(
                        "Parameter '"
                            + sym.getSimpleName()
                            + "' is read in the handler but not declared on the bound Operation")
                    .build());
          }
        }
        return super.visitMethodInvocation(node, null);
      }
    }.scan(handler, null);
    return Description.NO_MATCH;
  }

  private static @Nullable ExpressionTree resolveOperationInitializer(
      ExpressionTree arg, VisitorState state) {
    ExpressionTree stripped = ASTHelpers.stripParentheses(arg);
    if (stripped instanceof MethodInvocationTree) {
      return stripped;
    }
    Symbol sym = ASTHelpers.getSymbol(stripped);
    if (!(sym instanceof Symbol.VarSymbol)) {
      return null;
    }
    Tree decl = Trees.instance(JavacProcessingEnvironment.instance(state.context)).getTree(sym);
    if (decl instanceof VariableTree vt && vt.getInitializer() != null) {
      return ASTHelpers.stripParentheses(vt.getInitializer());
    }
    return null;
  }

  /**
   * Walks an {@code Operation.get(...).path(P).query(Q)...build()} chain; returns the set of
   * declared parameter symbols if the chain terminates at a known {@code Operation.*} factory, or
   * {@code null} if the operation expression is opaque (avoiding false positives).
   */
  private static @Nullable Set<Symbol> extractDeclaredParams(ExpressionTree expr) {
    Set<Symbol> params = new HashSet<>();
    ExpressionTree cur = expr;
    while (cur instanceof MethodInvocationTree call) {
      Symbol.MethodSymbol sym = ASTHelpers.getSymbol(call);
      if (sym == null) {
        return null;
      }
      String name = sym.getSimpleName().toString();
      if ("path".equals(name) || "query".equals(name)) {
        for (ExpressionTree a : call.getArguments()) {
          Symbol ps = ASTHelpers.getSymbol(a);
          if (ps != null) {
            params.add(ps);
          }
        }
      }
      ExpressionTree recv = ASTHelpers.getReceiver(call);
      if (recv == null) {
        return null;
      }
      if (sym.isStatic()
          && sym.owner != null
          && "io.logres.seroni.http.Operation"
              .equals(sym.owner.getQualifiedName().toString())) {
        return params;
      }
      cur = ASTHelpers.stripParentheses(recv);
    }
    return null;
  }
}
