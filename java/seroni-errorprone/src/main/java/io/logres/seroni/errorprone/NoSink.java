package io.logres.seroni.errorprone;

import static com.google.errorprone.BugPattern.SeverityLevel.ERROR;
import static com.google.errorprone.matchers.method.MethodMatchers.instanceMethod;

import com.google.errorprone.BugPattern;
import com.google.errorprone.VisitorState;
import com.google.errorprone.bugpatterns.BugChecker;
import com.google.errorprone.bugpatterns.BugChecker.MethodInvocationTreeMatcher;
import com.google.errorprone.bugpatterns.BugChecker.NewClassTreeMatcher;
import com.google.errorprone.matchers.Description;
import com.google.errorprone.matchers.Matcher;
import com.google.errorprone.util.ASTHelpers;
import com.sun.source.tree.BinaryTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.IdentifierTree;
import com.sun.source.tree.LambdaExpressionTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.NewClassTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.VariableTree;
import com.sun.source.util.TreePath;
import com.sun.source.util.TreeScanner;
import com.sun.tools.javac.code.Symbol;
import com.sun.tools.javac.code.Type;
import java.util.HashSet;
import java.util.Set;

/**
 * Compile-time guardrail (Go {@code fwvet/nosink} equivalent): prevents revealed secrets
 * ({@code Secret.reveal()}), opened PII ({@code ProtectedValue.reveal()}), and signed document
 * link URLs ({@code DocumentLink.url()}) from reaching SLF4J logs, trace spans, {@code ErrorLog},
 * stdout/stderr, or exception messages.
 */
@BugPattern(
    summary = "Revealed secrets, protected PII, and signed document link URLs must not reach logs, spans, stdout, or exceptions",
    severity = ERROR)
public final class NoSink extends BugChecker
    implements MethodInvocationTreeMatcher, NewClassTreeMatcher {

  private static final long serialVersionUID = 1L;

  private static final Matcher<ExpressionTree> TAINT_SOURCE =
      com.google.errorprone.matchers.Matchers.anyOf(
          instanceMethod().onExactClass("io.logres.seroni.config.Secret").named("reveal"),
          instanceMethod()
              .onExactClass("io.logres.seroni.protect.ProtectedValue")
              .named("reveal"),
          instanceMethod()
              .onExactClass("io.logres.seroni.doclinks.DocumentLink")
              .named("url"));

  private static final Matcher<ExpressionTree> LOG_OR_SPAN_SINK =
      com.google.errorprone.matchers.Matchers.anyOf(
          instanceMethod()
              .onDescendantOf("org.slf4j.Logger")
              .namedAnyOf("trace", "debug", "info", "warn", "error"),
          instanceMethod()
              .onDescendantOf("org.slf4j.spi.LoggingEventBuilder")
              .namedAnyOf("log", "addArgument", "addKeyValue", "setMessage"),
          instanceMethod()
              .onExactClass("io.logres.seroni.trace.Span")
              .namedAnyOf("attribute", "event", "fail"),
          com.google.errorprone.matchers.method.MethodMatchers.staticMethod()
              .onClass("io.logres.seroni.core.ErrorLog")
              .namedAnyOf("error", "warn", "info", "debug"),
          instanceMethod()
              .onDescendantOf("java.io.PrintStream")
              .namedAnyOf("print", "println", "printf", "format"));

  @Override
  public Description matchMethodInvocation(MethodInvocationTree tree, VisitorState state) {
    if (!LOG_OR_SPAN_SINK.matches(tree, state)) {
      return Description.NO_MATCH;
    }
    if (isPrintStreamCall(tree) && !isSystemOutOrErr(tree)) {
      return Description.NO_MATCH;
    }
    Set<Symbol> taintedLocals = collectTaintedLocals(state);
    for (ExpressionTree arg : tree.getArguments()) {
      if (isTainted(arg, taintedLocals, state)) {
        return buildDescription(arg)
            .setMessage(
                "Revealed secret, protected value, or signed document link URL must not be passed to a log, span, or output sink")
            .build();
      }
    }
    return Description.NO_MATCH;
  }

  @Override
  public Description matchNewClass(NewClassTree tree, VisitorState state) {
    Type type = ASTHelpers.getType(tree);
    if (type == null || !ASTHelpers.isSubtype(type, state.getSymtab().throwableType, state)) {
      return Description.NO_MATCH;
    }
    Set<Symbol> taintedLocals = collectTaintedLocals(state);
    for (ExpressionTree arg : tree.getArguments()) {
      if (isTainted(arg, taintedLocals, state)) {
        return buildDescription(arg)
            .setMessage(
                "Revealed secret, protected value, or signed document link URL must not be included in an exception message")
            .build();
      }
    }
    return Description.NO_MATCH;
  }

  private static boolean isPrintStreamCall(MethodInvocationTree tree) {
    Symbol.MethodSymbol sym = ASTHelpers.getSymbol(tree);
    return sym != null
        && sym.owner != null
        && "java.io.PrintStream".equals(sym.owner.getQualifiedName().toString());
  }

  private static boolean isSystemOutOrErr(MethodInvocationTree tree) {
    ExpressionTree receiver = ASTHelpers.getReceiver(tree);
    if (receiver == null) {
      return false;
    }
    Symbol sym = ASTHelpers.getSymbol(receiver);
    if (sym == null || sym.owner == null) {
      return false;
    }
    String field = sym.getSimpleName().toString();
    return "java.lang.System".equals(sym.owner.getQualifiedName().toString())
        && ("out".equals(field) || "err".equals(field));
  }

  private static Set<Symbol> collectTaintedLocals(VisitorState state) {
    Tree enclosing = null;
    for (TreePath p = state.getPath(); p != null; p = p.getParentPath()) {
      Tree leaf = p.getLeaf();
      if (leaf instanceof MethodTree || leaf instanceof LambdaExpressionTree) {
        enclosing = leaf;
        break;
      }
    }
    Set<Symbol> tainted = new HashSet<>();
    if (enclosing == null) {
      return tainted;
    }
    new TreeScanner<Void, Void>() {
      @Override
      public Void visitVariable(VariableTree node, Void unused) {
        ExpressionTree init = node.getInitializer();
        if (init != null && isTainted(init, tainted, state)) {
          Symbol sym = ASTHelpers.getSymbol(node);
          if (sym != null) {
            tainted.add(sym);
          }
        }
        return super.visitVariable(node, null);
      }
    }.scan(enclosing, null);
    return tainted;
  }

  private static boolean isTainted(ExpressionTree expr, Set<Symbol> taintedLocals, VisitorState state) {
    ExpressionTree stripped = ASTHelpers.stripParentheses(expr);
    if (TAINT_SOURCE.matches(stripped, state)) {
      return true;
    }
    if (stripped instanceof IdentifierTree id) {
      Symbol sym = ASTHelpers.getSymbol(id);
      return sym != null && taintedLocals.contains(sym);
    }
    if (stripped instanceof BinaryTree bin) {
      return isTainted(bin.getLeftOperand(), taintedLocals, state)
          || isTainted(bin.getRightOperand(), taintedLocals, state);
    }
    if (stripped instanceof MethodInvocationTree call) {
      ExpressionTree recv = ASTHelpers.getReceiver(call);
      if (recv != null && isTainted(recv, taintedLocals, state)) {
        return true;
      }
      Symbol.MethodSymbol sym = ASTHelpers.getSymbol(call);
      if (sym != null && sym.owner != null) {
        String owner = sym.owner.getQualifiedName().toString();
        if ("java.lang.String".equals(owner) || "java.util.Objects".equals(owner)) {
          for (ExpressionTree arg : call.getArguments()) {
            if (isTainted(arg, taintedLocals, state)) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }
}
