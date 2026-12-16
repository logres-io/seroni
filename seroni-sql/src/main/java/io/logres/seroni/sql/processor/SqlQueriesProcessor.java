package io.logres.seroni.sql.processor;

import java.io.IOException;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import javax.annotation.processing.AbstractProcessor;
import javax.annotation.processing.RoundEnvironment;
import javax.lang.model.SourceVersion;
import javax.lang.model.element.AnnotationMirror;
import javax.lang.model.element.Element;
import javax.lang.model.element.ElementKind;
import javax.lang.model.element.ExecutableElement;
import javax.lang.model.element.Modifier;
import javax.lang.model.element.NestingKind;
import javax.lang.model.element.RecordComponentElement;
import javax.lang.model.element.TypeElement;
import javax.lang.model.element.VariableElement;
import javax.lang.model.type.DeclaredType;
import javax.lang.model.type.TypeKind;
import javax.lang.model.type.TypeMirror;
import javax.lang.model.util.Elements;
import javax.lang.model.util.Types;
import javax.tools.Diagnostic;
import javax.tools.FileObject;
import javax.tools.StandardLocation;
import org.jspecify.annotations.Nullable;

/**
 * Annotation processor for {@code @SqlQueries} interfaces.
 *
 * <p>Validates every {@code @Sql} / {@code @SqlFile} method's named {@code :param} bindings, first
 * {@code Connection}/{@code Tx} parameter, and return type at compile time, then generates {@code
 * <InterfaceName>Impl} implementing the interface with a {@code QUERIES} list for PostgreSQL {@code
 * PREPARE} verification via {@code SqlSchemaCheck.verify}.
 */
public final class SqlQueriesProcessor extends AbstractProcessor {

  /** Public no-arg constructor required by {@link java.util.ServiceLoader}. */
  public SqlQueriesProcessor() {}

  @Override
  public Set<String> getSupportedAnnotationTypes() {
    return Set.of(TypeInspector.SQL_QUERIES);
  }

  @Override
  public SourceVersion getSupportedSourceVersion() {
    return SourceVersion.latestSupported();
  }

  @Override
  public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment round) {
    if (round.processingOver()) {
      return false;
    }
    TypeElement ann = processingEnv.getElementUtils().getTypeElement(TypeInspector.SQL_QUERIES);
    if (ann == null) {
      return false;
    }
    for (Element element : round.getElementsAnnotatedWith(ann)) {
      processInterface(element);
    }
    return true;
  }

  private void processInterface(Element element) {
    if (element.getKind() != ElementKind.INTERFACE) {
      error(element, "@SqlQueries can only annotate an interface");
      return;
    }
    TypeElement iface = (TypeElement) element;
    if (iface.getNestingKind() != NestingKind.TOP_LEVEL) {
      error(iface, "@SqlQueries interface " + iface.getSimpleName() + " must be top-level");
      return;
    }
    if (!iface.getTypeParameters().isEmpty()) {
      error(iface, "@SqlQueries interface " + iface.getSimpleName() + " cannot be generic");
      return;
    }

    Elements elements = processingEnv.getElementUtils();
    Types types = processingEnv.getTypeUtils();
    String packageName = Imports.packageOf(iface);

    List<SqlMethodModel> methods = new ArrayList<>();
    Map<String, Integer> constantCounts = new HashMap<>();
    boolean failed = false;

    for (Element enclosed : iface.getEnclosedElements()) {
      if (enclosed.getKind() != ElementKind.METHOD) {
        continue;
      }
      ExecutableElement method = (ExecutableElement) enclosed;
      if (method.getModifiers().contains(Modifier.DEFAULT)
          || method.getModifiers().contains(Modifier.STATIC)) {
        continue;
      }

      SqlMethodModel model =
          analyzeMethod(elements, types, packageName, method, constantCounts);
      if (model == null) {
        failed = true;
      } else {
        methods.add(model);
      }
    }

    if (failed) {
      return;
    }

    String implQualified =
        SqlQueriesWriter.qualified(packageName, SqlQueriesWriter.implSimpleName(iface));
    String source = SqlQueriesWriter.write(packageName, iface, methods);
    writeSource(iface, implQualified, source);
  }

  private @Nullable SqlMethodModel analyzeMethod(
      Elements elements,
      Types types,
      String packageName,
      ExecutableElement method,
      Map<String, Integer> constantCounts) {
    String methodName = method.getSimpleName().toString();
    AnnotationMirror sqlAnn = TypeInspector.findAnnotation(method, TypeInspector.SQL);
    AnnotationMirror fileAnn = TypeInspector.findAnnotation(method, TypeInspector.SQL_FILE);

    if (sqlAnn == null && fileAnn == null) {
      error(method, "every abstract method on @SqlQueries must declare @Sql or @SqlFile");
      return null;
    }
    if (sqlAnn != null && fileAnn != null) {
      error(method, "declare either @Sql or @SqlFile on '" + methodName + "', not both");
      return null;
    }

    String rawSql;
    if (sqlAnn != null) {
      rawSql = TypeInspector.annotationString(elements, sqlAnn, "value");
    } else {
      String path = TypeInspector.annotationString(elements, fileAnn, "value");
      rawSql = loadResource(method, path);
      if (rawSql == null) {
        return null;
      }
    }
    if (rawSql.isBlank()) {
      error(method, "SQL statement on '" + methodName + "' cannot be blank");
      return null;
    }

    List<? extends VariableElement> allParams = method.getParameters();
    if (allParams.isEmpty()) {
      error(
          method,
          "first parameter of '"
              + methodName
              + "' must be java.sql.Connection or io.logres.seroni.usecase.Tx");
      return null;
    }

    VariableElement firstParam = allParams.getFirst();
    SqlMethodModel.ConnectionKind connKind;
    if (TypeInspector.isDeclared(firstParam.asType(), TypeInspector.CONNECTION)) {
      connKind = SqlMethodModel.ConnectionKind.CONNECTION;
    } else if (TypeInspector.isDeclared(firstParam.asType(), TypeInspector.TX)) {
      connKind = SqlMethodModel.ConnectionKind.TX;
    } else {
      error(
          firstParam,
          "first parameter of '"
              + methodName
              + "' must be java.sql.Connection or io.logres.seroni.usecase.Tx, found "
              + firstParam.asType());
      return null;
    }
    String connParamName = firstParam.getSimpleName().toString();

    SqlLexer.ParsedSql parsed = SqlLexer.parse(rawSql);

    // Inspect bind parameters (everything after Connection / Tx)
    List<SqlMethodModel.ParamSpec> paramSpecs = new ArrayList<>();
    Map<String, String> exactToJava = new LinkedHashMap<>();
    Map<String, String> snakeToJava = new HashMap<>();
    boolean paramError = false;

    for (int i = 1; i < allParams.size(); i++) {
      VariableElement p = allParams.get(i);
      String pName = p.getSimpleName().toString();
      TypeMirror pType = p.asType();
      if (!TypeInspector.isSupportedParamType(elements, types, pType, packageName)) {
        error(p, "unsupported SQL parameter type " + pType + " for '" + pName + "'");
        paramError = true;
        continue;
      }
      boolean nullable = TypeInspector.isNullable(p, pType);
      boolean isCol = TypeInspector.isCollection(elements, types, pType);
      boolean isEnum = TypeInspector.isEnum(pType);
      TypeInspector.ValueTypeSpec vt = TypeInspector.valueType(pType, packageName);
      paramSpecs.add(new SqlMethodModel.ParamSpec(pName, pType, nullable, isCol, isEnum, vt));
      exactToJava.put(pName, pName);
      snakeToJava.putIfAbsent(SqlLexer.toSnakeCase(pName), pName);
    }

    // Resolve every :sqlParam against declared Java parameters (exact match or snake_case -> camel)
    List<String> boundJavaNames = new ArrayList<>(parsed.paramNames().size());
    Set<String> usedJavaParams = new LinkedHashSet<>();

    for (String sqlParam : parsed.paramNames()) {
      String javaName = exactToJava.get(sqlParam);
      if (javaName == null) {
        String camel = SqlLexer.toLowerCamel(sqlParam);
        javaName = exactToJava.get(camel);
      }
      if (javaName == null) {
        javaName = snakeToJava.get(sqlParam);
      }
      if (javaName == null) {
        error(
            method,
            "SQL parameter ':"
                + sqlParam
                + "' has no matching Java parameter on "
                + methodName
                + "(...)");
        paramError = true;
      } else {
        boundJavaNames.add(javaName);
        usedJavaParams.add(javaName);
      }
    }

    for (String declared : exactToJava.keySet()) {
      if (!usedJavaParams.contains(declared)) {
        error(
            method,
            "method parameter '"
                + declared
                + "' on '"
                + methodName
                + "' is not referenced in SQL (use :"
                + declared
                + ")");
        paramError = true;
      }
    }

    if (paramError) {
      return null;
    }

    String baseConst = SqlLexer.toUpperSnakeCase(methodName) + "_SQL";
    int seen = constantCounts.merge(baseConst, 1, Integer::sum);
    String sqlConstantName = seen == 1 ? baseConst : SqlLexer.toUpperSnakeCase(methodName) + "_" + seen + "_SQL";

    boolean throwsSql = TypeInspector.throwsSqlException(elements, types, method);
    TypeMirror ret = method.getReturnType();

    if (parsed.mutation()) {
      SqlMethodModel.ReturnKind kind =
          switch (ret.getKind()) {
            case VOID -> SqlMethodModel.ReturnKind.VOID;
            case INT -> SqlMethodModel.ReturnKind.INT_COUNT;
            case LONG -> SqlMethodModel.ReturnKind.LONG_COUNT;
            default -> {
              error(
                  method,
                  "mutation SQL on '"
                      + methodName
                      + "' must return void, int, or long (add RETURNING to map rows)");
              yield null;
            }
          };
      if (kind == null) {
        return null;
      }
      return new SqlMethodModel(
          methodName,
          sqlConstantName,
          connParamName,
          connKind,
          paramSpecs,
          parsed.rewrittenSql(),
          boundJavaNames,
          kind,
          ret,
          ret,
          null,
          null,
          throwsSql);
    }

    if (ret.getKind() == TypeKind.VOID) {
      error(method, "SELECT/RETURNING query '" + methodName + "' cannot return void");
      return null;
    }

    SqlMethodModel.ReturnKind returnKind;
    TypeMirror elementType;

    if (TypeInspector.isDeclared(ret, TypeInspector.LIST)) {
      elementType = singleTypeArg(method, ret, "List");
      if (elementType == null) {
        return null;
      }
      returnKind = SqlMethodModel.ReturnKind.LIST;
    } else if (TypeInspector.isDeclared(ret, TypeInspector.OPTIONAL)) {
      elementType = singleTypeArg(method, ret, "Optional");
      if (elementType == null) {
        return null;
      }
      returnKind = SqlMethodModel.ReturnKind.OPTIONAL;
    } else {
      elementType = ret;
      boolean nullableReturn = TypeInspector.isNullable(method, ret);
      returnKind =
          nullableReturn
              ? SqlMethodModel.ReturnKind.NULLABLE_ONE
              : SqlMethodModel.ReturnKind.ONE;
    }

    TypeElement recordEl = null;
    TypeInspector.ValueTypeSpec returnValueType = null;

    if (TypeInspector.isRecord(elementType)) {
      TypeElement el = (TypeElement) ((DeclaredType) elementType).asElement();
      if (!((DeclaredType) elementType).getTypeArguments().isEmpty()) {
        error(method, "generic record return type " + elementType + " is not supported on '" + methodName + "'");
        return null;
      }
      if (el.getRecordComponents().isEmpty()) {
        error(method, "record " + el.getSimpleName() + " must have at least one component");
        return null;
      }
      for (RecordComponentElement comp : el.getRecordComponents()) {
        if (!TypeInspector.isSupportedComponentType(comp.asType(), packageName)) {
          error(
              method,
              "record "
                  + el.getSimpleName()
                  + " component '"
                  + comp.getSimpleName()
                  + "' has unsupported SQL column type "
                  + comp.asType());
          return null;
        }
      }
      recordEl = el;
    } else if (TypeInspector.scalarKind(elementType) == null
        && !TypeInspector.isEnum(elementType)) {
      returnValueType = TypeInspector.valueType(elementType, packageName);
      if (returnValueType == null) {
        error(method, "unsupported SQL return element type " + elementType + " on '" + methodName + "'");
        return null;
      }
    }

    return new SqlMethodModel(
        methodName,
        sqlConstantName,
        connParamName,
        connKind,
        paramSpecs,
        parsed.rewrittenSql(),
        boundJavaNames,
        returnKind,
        ret,
        elementType,
        recordEl,
        returnValueType,
        throwsSql);
  }

  private @Nullable TypeMirror singleTypeArg(
      ExecutableElement method, TypeMirror type, String wrapper) {
    List<? extends TypeMirror> args = ((DeclaredType) type).getTypeArguments();
    if (args.size() != 1 || args.getFirst().getKind() == TypeKind.WILDCARD) {
      error(
          method,
          wrapper
              + " return type on '"
              + method.getSimpleName()
              + "' requires a single concrete type argument");
      return null;
    }
    return args.getFirst();
  }

  private @Nullable String loadResource(Element target, String resourcePath) {
    String clean = resourcePath.startsWith("/") ? resourcePath.substring(1) : resourcePath;
    for (StandardLocation loc :
        List.of(
            StandardLocation.CLASS_OUTPUT,
            StandardLocation.CLASS_PATH,
            StandardLocation.SOURCE_PATH)) {
      try {
        FileObject fo = processingEnv.getFiler().getResource(loc, "", clean);
        return fo.getCharContent(false).toString();
      } catch (IOException ignored) {
        // Try next location.
      }
    }
    try {
      FileObject marker =
          processingEnv.getFiler().getResource(StandardLocation.CLASS_OUTPUT, "", "__seroni_probe__");
      Path outPath = Path.of(marker.toUri()).getParent();
      Path cursor = outPath;
      for (int depth = 0; depth < 6 && cursor != null; depth++) {
        for (String rel :
            List.of(
                "src/main/resources",
                "src/test/resources",
                "target/classes",
                "target/test-classes")) {
          Path candidate = cursor.resolve(rel).resolve(clean);
          if (Files.isRegularFile(candidate)) {
            return Files.readString(candidate, StandardCharsets.UTF_8);
          }
        }
        cursor = cursor.getParent();
      }
    } catch (Exception ignored) {
      // Fall through to cwd lookup.
    }
    for (String prefix : List.of("src/main/resources", "src/test/resources", "")) {
      Path candidate = prefix.isEmpty() ? Path.of(clean) : Path.of(prefix, clean);
      if (Files.isRegularFile(candidate)) {
        try {
          return Files.readString(candidate, StandardCharsets.UTF_8);
        } catch (IOException ignored) {
          // Try next prefix.
        }
      }
    }
    error(target, "could not read @SqlFile resource '" + resourcePath + "'");
    return null;
  }

  private void writeSource(TypeElement originating, String qualifiedName, String source) {
    try (Writer w =
        processingEnv.getFiler().createSourceFile(qualifiedName, originating).openWriter()) {
      w.write(source);
    } catch (IOException e) {
      error(originating, "cannot write " + qualifiedName + ": " + e.getMessage());
    }
  }

  private void error(Element element, String message) {
    processingEnv.getMessager().printMessage(Diagnostic.Kind.ERROR, message, element);
  }
}
