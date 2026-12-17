package io.logres.seroni.errorprone;

import static com.google.errorprone.BugPattern.SeverityLevel.ERROR;

import com.google.errorprone.BugPattern;
import com.google.errorprone.VisitorState;
import com.google.errorprone.bugpatterns.BugChecker;
import com.google.errorprone.bugpatterns.BugChecker.ClassTreeMatcher;
import com.google.errorprone.matchers.Description;
import com.google.errorprone.util.ASTHelpers;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.IdentifierTree;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.VariableTree;
import com.sun.source.util.TreeScanner;
import com.sun.tools.javac.code.Symbol;
import com.sun.tools.javac.code.Symbol.ClassSymbol;
import com.sun.tools.javac.code.Symbol.MethodSymbol;
import com.sun.tools.javac.code.Symbol.RecordComponent;
import com.sun.tools.javac.code.Symbol.VarSymbol;
import com.sun.tools.javac.code.Type;
import com.sun.tools.javac.code.Type.ArrayType;
import com.sun.tools.javac.code.Type.ClassType;
import com.sun.tools.javac.code.Type.TypeVar;
import com.sun.tools.javac.code.Type.WildcardType;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import javax.lang.model.element.Modifier;
import org.jspecify.annotations.Nullable;

/**
 * Compile-time guardrail (Go {@code seronivet/auditdata} and TypeScript {@code auditCommand}
 * equivalent):
 *
 * <ol>
 *   <li>Every record/class implementing {@code io.logres.seroni.usecase.AuditData} must account
 *       for every field: each field must either be referenced in {@code auditData()} or annotated
 *       with {@code @AuditOmit} (and never both).
 *   <li>Sensitive fields ({@code Secret}, {@code ProtectedValue}, {@code DocumentLink}) must carry
 *       {@code @AuditOmit} and must never be referenced inside {@code auditData()}.
 *   <li>Every concrete {@code UseCase<C, ...>} or {@code LoadedUseCase<C, ...>} command type
 *       {@code C} must implement either {@code AuditData} or {@code NoAuditData} (and never both).
 * </ol>
 */
@BugPattern(
    summary =
        "Use-case commands must explicitly classify audit fields (@AuditOmit) or implement NoAuditData, and never audit sensitive fields",
    severity = ERROR)
public final class AuditDataCheck extends BugChecker implements ClassTreeMatcher {

  private static final long serialVersionUID = 1L;

  private static final String AUDIT_DATA = "io.logres.seroni.usecase.AuditData";
  private static final String NO_AUDIT_DATA = "io.logres.seroni.usecase.NoAuditData";
  private static final String AUDIT_OMIT = "io.logres.seroni.usecase.AuditOmit";
  private static final String USE_CASE = "io.logres.seroni.usecase.UseCase";
  private static final String LOADED_USE_CASE = "io.logres.seroni.usecase.LoadedUseCase";

  private static final Set<String> SENSITIVE_TYPES =
      Set.of(
          "io.logres.seroni.config.Secret",
          "io.logres.seroni.protect.ProtectedValue",
          "io.logres.seroni.doclinks.DocumentLink");

  @Override
  public Description matchClass(ClassTree tree, VisitorState state) {
    ClassSymbol sym = ASTHelpers.getSymbol(tree);
    if (sym == null) {
      return Description.NO_MATCH;
    }

    Type auditDataType = state.getTypeFromString(AUDIT_DATA);
    Type noAuditDataType = state.getTypeFromString(NO_AUDIT_DATA);

    boolean isAuditData =
        auditDataType != null && ASTHelpers.isSubtype(sym.type, auditDataType, state);
    boolean isNoAuditData =
        noAuditDataType != null && ASTHelpers.isSubtype(sym.type, noAuditDataType, state);

    if (isAuditData && isNoAuditData) {
      state.reportMatch(
          buildDescription(tree)
              .setMessage(
                  "Command "
                      + sym.getSimpleName()
                      + " implements both AuditData and NoAuditData; remove one")
              .build());
    }

    if (isAuditData && !sym.isInterface() && !sym.getModifiers().contains(Modifier.ABSTRACT)) {
      checkAuditDataImpl(tree, sym, state);
    }

    if (!sym.isInterface() && !sym.getModifiers().contains(Modifier.ABSTRACT)) {
      checkUseCaseCommand(tree, sym, auditDataType, noAuditDataType, state);
    }

    return Description.NO_MATCH;
  }

  private void checkAuditDataImpl(ClassTree tree, ClassSymbol sym, VisitorState state) {
    MethodTree auditMethod = findAuditDataMethod(tree);
    if (auditMethod == null || auditMethod.getBody() == null) {
      return;
    }

    Set<String> referencedNames = collectReferencedFieldNames(auditMethod, sym);
    List<FieldInfo> fields = collectFields(tree, sym, state);

    for (FieldInfo f : fields) {
      boolean isRef = referencedNames.contains(f.name);
      boolean sensitive = containsSensitiveType(f.type, new HashSet<>());

      if (sensitive) {
        if (isRef) {
          state.reportMatch(
              buildDescription(auditMethod)
                  .setMessage(
                      "auditData() on "
                          + sym.getSimpleName()
                          + " must not reference sensitive field '"
                          + f.name
                          + "'; annotate it @AuditOmit")
                  .build());
        }
        if (!f.omitted) {
          state.reportMatch(
              buildDescription(f.reportNode)
                  .setMessage(
                      "Sensitive field '"
                          + f.name
                          + "' on "
                          + sym.getSimpleName()
                          + " must be annotated @AuditOmit")
                  .build());
        }
        continue;
      }

      if (f.omitted && isRef) {
        state.reportMatch(
            buildDescription(auditMethod)
                .setMessage(
                    "Field '"
                        + f.name
                        + "' on "
                        + sym.getSimpleName()
                        + " is annotated @AuditOmit but referenced in auditData()")
                .build());
      } else if (!f.omitted && !isRef) {
        state.reportMatch(
            buildDescription(f.reportNode)
                .setMessage(
                    "Field '"
                        + f.name
                        + "' on "
                        + sym.getSimpleName()
                        + " is neither referenced in auditData() nor annotated @AuditOmit")
                .build());
      }
    }
  }

  private void checkUseCaseCommand(
      ClassTree tree,
      ClassSymbol sym,
      @Nullable Type auditDataType,
      @Nullable Type noAuditDataType,
      VisitorState state) {
    for (String ifaceName : List.of(USE_CASE, LOADED_USE_CASE)) {
      Symbol ifaceSym = state.getSymbolFromString(ifaceName);
      if (ifaceSym == null) {
        continue;
      }
      Type superType = state.getTypes().asSuper(sym.type, ifaceSym);
      if (!(superType instanceof ClassType ct) || ct.getTypeArguments().isEmpty()) {
        continue;
      }
      Type cmdType = ct.getTypeArguments().get(0);
      if (cmdType instanceof TypeVar || cmdType.isPrimitive()) {
        continue;
      }
      boolean hasAudit =
          auditDataType != null && ASTHelpers.isSubtype(cmdType, auditDataType, state);
      boolean hasNoAudit =
          noAuditDataType != null && ASTHelpers.isSubtype(cmdType, noAuditDataType, state);
      if (!hasAudit && !hasNoAudit) {
        state.reportMatch(
            buildDescription(tree)
                .setMessage(
                    "Use-case command "
                        + cmdType.tsym.getSimpleName()
                        + " neither implements AuditData nor NoAuditData")
                .build());
      }
      return;
    }
  }

  private static @Nullable MethodTree findAuditDataMethod(ClassTree tree) {
    for (Tree member : tree.getMembers()) {
      if (member instanceof MethodTree mt
          && mt.getName().contentEquals("auditData")
          && mt.getParameters().isEmpty()) {
        return mt;
      }
    }
    return null;
  }

  private static Set<String> collectReferencedFieldNames(MethodTree method, ClassSymbol owner) {
    Set<String> names = new HashSet<>();
    new TreeScanner<Void, Void>() {
      @Override
      public Void visitIdentifier(IdentifierTree node, Void unused) {
        Symbol s = ASTHelpers.getSymbol(node);
        if (s instanceof VarSymbol && owner.equals(s.owner)) {
          names.add(s.getSimpleName().toString());
        }
        return super.visitIdentifier(node, null);
      }

      @Override
      public Void visitMemberSelect(MemberSelectTree node, Void unused) {
        Symbol s = ASTHelpers.getSymbol(node);
        if (s instanceof VarSymbol && owner.equals(s.owner)) {
          names.add(s.getSimpleName().toString());
        }
        return super.visitMemberSelect(node, null);
      }

      @Override
      public Void visitMethodInvocation(MethodInvocationTree node, Void unused) {
        MethodSymbol m = ASTHelpers.getSymbol(node);
        if (m != null && owner.equals(m.owner) && m.getParameters().isEmpty()) {
          // Record accessor call such as customer() or this.customer()
          names.add(m.getSimpleName().toString());
        }
        return super.visitMethodInvocation(node, null);
      }
    }.scan(method.getBody(), null);
    return names;
  }

  private static List<FieldInfo> collectFields(
      ClassTree tree, ClassSymbol sym, VisitorState state) {
    List<FieldInfo> result = new ArrayList<>();
    if (sym.isRecord()) {
      for (RecordComponent rc : sym.getRecordComponents()) {
        String name = rc.getSimpleName().toString();
        boolean omitted = ASTHelpers.hasAnnotation(rc, AUDIT_OMIT, state);
        Tree reportNode = tree;
        for (Tree member : tree.getMembers()) {
          if (member instanceof VariableTree vt && vt.getName().contentEquals(name)) {
            reportNode = vt;
            VarSymbol vs = ASTHelpers.getSymbol(vt);
            if (vs != null && ASTHelpers.hasAnnotation(vs, AUDIT_OMIT, state)) {
              omitted = true;
            }
            break;
          }
        }
        result.add(new FieldInfo(name, rc.type, omitted, reportNode));
      }
      return result;
    }

    for (Tree member : tree.getMembers()) {
      if (!(member instanceof VariableTree vt)) {
        continue;
      }
      VarSymbol vs = ASTHelpers.getSymbol(vt);
      if (vs == null || vs.isStatic()) {
        continue;
      }
      boolean omitted = ASTHelpers.hasAnnotation(vs, AUDIT_OMIT, state);
      result.add(new FieldInfo(vs.getSimpleName().toString(), vs.type, omitted, vt));
    }
    return result;
  }

  private static boolean containsSensitiveType(@Nullable Type t, Set<Type> seen) {
    if (t == null || !seen.add(t)) {
      return false;
    }
    if (t.tsym != null && SENSITIVE_TYPES.contains(t.tsym.getQualifiedName().toString())) {
      return true;
    }
    if (t instanceof ArrayType at) {
      return containsSensitiveType(at.elemtype, seen);
    }
    if (t instanceof WildcardType wt) {
      return containsSensitiveType(wt.type, seen);
    }
    if (t instanceof ClassType ct) {
      for (Type arg : ct.getTypeArguments()) {
        if (containsSensitiveType(arg, seen)) {
          return true;
        }
      }
    }
    return false;
  }

  private record FieldInfo(String name, Type type, boolean omitted, Tree reportNode) {}
}
