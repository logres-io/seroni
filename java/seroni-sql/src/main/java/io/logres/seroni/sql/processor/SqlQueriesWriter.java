package io.logres.seroni.sql.processor;

import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import javax.lang.model.element.RecordComponentElement;
import javax.lang.model.element.TypeElement;
import javax.lang.model.type.ArrayType;
import javax.lang.model.type.DeclaredType;
import javax.lang.model.type.TypeMirror;

/**
 * Generates {@code <InterfaceName>Impl} implementing a {@code @SqlQueries} interface with zero
 * runtime reflection, NullAway compliance, Seroni {@code -- name:} SQL headers, and {@code QUERIES}
 * for {@code SqlSchemaCheck.verify}.
 */
final class SqlQueriesWriter {

  private SqlQueriesWriter() {}

  static String implSimpleName(TypeElement iface) {
    return iface.getSimpleName().toString() + "Impl";
  }

  static String qualified(String packageName, String simpleName) {
    return packageName.isEmpty() ? simpleName : packageName + "." + simpleName;
  }

  static String write(String packageName, TypeElement iface, List<SqlMethodModel> methods) {
    Imports imports = new Imports(packageName);
    String ifaceName = imports.use(iface);
    String implName = implSimpleName(iface);
    String nullMarked = imports.use(TypeInspector.NULL_MARKED);
    String sqlSupport = imports.use(TypeInspector.SQL_SUPPORT);
    String sqlStatement = imports.use(TypeInspector.SQL_STATEMENT);
    String listType = imports.use(TypeInspector.LIST);

    // Collect distinct record types needing generated SqlRowMapper fields.
    Map<String, TypeElement> recordMappers = new LinkedHashMap<>();
    Map<String, String> recordFieldNames = new HashMap<>();
    int mapperIndex = 0;
    for (SqlMethodModel m : methods) {
      if (m.recordElement != null) {
        String key = m.recordElement.getQualifiedName().toString();
        if (!recordMappers.containsKey(key)) {
          recordMappers.put(key, m.recordElement);
          String fieldName =
              "MAPPER_" + SqlLexer.toUpperSnakeCase(m.recordElement.getSimpleName().toString());
          if (recordFieldNames.containsValue(fieldName)) {
            fieldName = fieldName + "_" + (++mapperIndex);
          }
          recordFieldNames.put(key, fieldName);
        }
      }
    }

    StringBuilder body = new StringBuilder(4096);
    body.append("/** Generated implementation of {@link ").append(ifaceName).append("}. */\n");
    body.append("@").append(nullMarked).append("\n");
    body.append("public final class ")
        .append(implName)
        .append(" implements ")
        .append(ifaceName)
        .append(" {\n\n");

    body.append("  /** Singleton implementation instance. */\n");
    body.append("  public static final ")
        .append(implName)
        .append(" INSTANCE = new ")
        .append(implName)
        .append("();\n\n");

    // Named SQL constants (-- name: <methodName>\n<sql>)
    for (SqlMethodModel m : methods) {
      String namedSql = "-- name: " + m.methodName + "\n" + m.rewrittenSql;
      body.append("  public static final String ")
          .append(m.sqlConstantName)
          .append(" = \"")
          .append(escapeJava(namedSql))
          .append("\";\n");
    }

    // QUERIES list for SqlSchemaCheck.verify
    body.append("\n  /** Every query declared on {@link ")
        .append(ifaceName)
        .append("}, for {@code SqlSchemaCheck.verify}. */\n");
    body.append("  public static final ")
        .append(listType)
        .append("<")
        .append(sqlStatement)
        .append("> QUERIES = ")
        .append(listType)
        .append(".of(");
    if (!methods.isEmpty()) {
      body.append("\n");
      for (int i = 0; i < methods.size(); i++) {
        SqlMethodModel m = methods.get(i);
        body.append("      new ")
            .append(sqlStatement)
            .append("(\"")
            .append(escapeJava(m.methodName))
            .append("\", ")
            .append(m.sqlConstantName)
            .append(")");
        body.append(i + 1 < methods.size() ? ",\n" : "\n  ");
      }
    }
    body.append(");\n");

    // Generated record mappers (column-name resolved once per ResultSet, positional fallback)
    for (Map.Entry<String, TypeElement> entry : recordMappers.entrySet()) {
      String fieldName = Objects.requireNonNull(recordFieldNames.get(entry.getKey()));
      appendRecordMapper(body, imports, packageName, sqlSupport, fieldName, entry.getValue());
    }

    body.append("\n  private ").append(implName).append("() {}\n");

    // Methods
    for (SqlMethodModel m : methods) {
      appendMethod(body, imports, packageName, sqlSupport, recordFieldNames, m);
    }

    body.append("}\n");

    StringBuilder out = new StringBuilder(body.length() + 512);
    if (!packageName.isEmpty()) {
      out.append("package ").append(packageName).append(";\n\n");
    }
    List<String> impLines = imports.lines();
    if (!impLines.isEmpty()) {
      for (String imp : impLines) {
        out.append(imp).append("\n");
      }
      out.append("\n");
    }
    out.append(body);
    return out.toString();
  }

  private static void appendRecordMapper(
      StringBuilder body,
      Imports imports,
      String packageName,
      String sqlSupport,
      String fieldName,
      TypeElement recordType) {
    String rowMapperType = imports.use(TypeInspector.SQL_ROW_MAPPER);
    String resultSetType = imports.use(TypeInspector.RESULT_SET);
    String sqlExType = imports.use(TypeInspector.SQL_EXCEPTION);
    String recordRef = imports.use(recordType);
    List<? extends RecordComponentElement> components = recordType.getRecordComponents();

    body.append("\n  private static final ")
        .append(rowMapperType)
        .append("<")
        .append(recordRef)
        .append("> ")
        .append(fieldName)
        .append(" =\n      new ")
        .append(rowMapperType)
        .append("<")
        .append(recordRef)
        .append(">() {\n");
    body.append("        @Override\n");
    body.append("        public ")
        .append(recordRef)
        .append(" map(")
        .append(resultSetType)
        .append(" rs) throws ")
        .append(sqlExType)
        .append(" {\n");
    body.append("          return bind(rs).map(rs);\n");
    body.append("        }\n\n");
    body.append("        @Override\n");
    body.append("        public ")
        .append(rowMapperType)
        .append("<")
        .append(recordRef)
        .append("> bind(")
        .append(resultSetType)
        .append(" rs) throws ")
        .append(sqlExType)
        .append(" {\n");
    body.append("          int[] cols =\n              ")
        .append(sqlSupport)
        .append(".resolveColumns(\n                  rs,\n                  \"")
        .append(escapeJava(recordType.getSimpleName().toString()))
        .append("\",\n                  new String[] {");
    for (int i = 0; i < components.size(); i++) {
      if (i > 0) {
        body.append(", ");
      }
      String exact = components.get(i).getSimpleName().toString().toLowerCase(Locale.ROOT);
      body.append("\"").append(escapeJava(exact)).append("\"");
    }
    body.append("},\n                  new String[] {");
    for (int i = 0; i < components.size(); i++) {
      if (i > 0) {
        body.append(", ");
      }
      String snake = SqlLexer.toSnakeCase(components.get(i).getSimpleName().toString());
      body.append("\"").append(escapeJava(snake)).append("\"");
    }
    body.append("});\n");
    for (int i = 0; i < components.size(); i++) {
      body.append("          int c").append(i).append(" = cols[").append(i).append("];\n");
    }

    // Check if any nullable value-wrapper component needs a local temp variable inside the lambda
    boolean needsBlockLambda = false;
    for (RecordComponentElement comp : components) {
      if (TypeInspector.isNullableComponent(comp)
          && TypeInspector.valueType(comp.asType(), packageName) != null) {
        needsBlockLambda = true;
        break;
      }
    }

    if (needsBlockLambda) {
      body.append("          return row -> {\n");
      String[] exprs = new String[components.size()];
      for (int i = 0; i < components.size(); i++) {
        RecordComponentElement comp = components.get(i);
        boolean nullable = TypeInspector.isNullableComponent(comp);
        TypeInspector.ValueTypeSpec vt = TypeInspector.valueType(comp.asType(), packageName);
        if (nullable && vt != null) {
          String rawVar = "raw" + i;
          String nullableAnn = imports.use(TypeInspector.NULLABLE);
          String rawType = boxedScalarType(imports, vt.scalarKind(), nullableAnn);
          body.append("            ")
              .append(rawType)
              .append(" ")
              .append(rawVar)
              .append(" = ")
              .append(sqlSupport)
              .append(".")
              .append(vt.scalarKind().nullableReader)
              .append("(row, c")
              .append(i)
              .append(");\n");
          exprs[i] =
              rawVar + " == null ? null : " + wrapValueExpr(imports, vt, rawVar);
        } else {
          exprs[i] =
              readComponentExpr(imports, packageName, sqlSupport, comp.asType(), nullable, "c" + i);
        }
      }
      body.append("            return new ").append(recordRef).append("(");
      for (int i = 0; i < exprs.length; i++) {
        body.append(i > 0 ? ",\n                " : "\n                ").append(exprs[i]);
      }
      body.append(");\n");
      body.append("          };\n");
    } else {
      body.append("          return row ->\n              new ").append(recordRef).append("(");
      for (int i = 0; i < components.size(); i++) {
        RecordComponentElement comp = components.get(i);
        boolean nullable = TypeInspector.isNullableComponent(comp);
        String expr =
            readComponentExpr(imports, packageName, sqlSupport, comp.asType(), nullable, "c" + i);
        body.append(i > 0 ? ",\n                  " : "\n                  ").append(expr);
      }
      body.append(");\n");
    }

    body.append("        }\n");
    body.append("      };\n");
  }

  private static void appendMethod(
      StringBuilder body,
      Imports imports,
      String packageName,
      String sqlSupport,
      Map<String, String> recordFieldNames,
      SqlMethodModel m) {
    body.append("\n  @Override\n  public ");
    if (m.returnKind == SqlMethodModel.ReturnKind.NULLABLE_ONE) {
      String nullableAnn = imports.use(TypeInspector.NULLABLE);
      body.append(Imports.annotateNullable(renderType(imports, m.returnType), nullableAnn));
    } else {
      body.append(renderType(imports, m.returnType));
    }
    body.append(" ").append(m.methodName).append("(");

    String connTypeRef =
        m.connectionKind == SqlMethodModel.ConnectionKind.TX
            ? imports.use(TypeInspector.TX)
            : imports.use(TypeInspector.CONNECTION);
    body.append(connTypeRef).append(" ").append(m.connectionParamName);

    Map<String, SqlMethodModel.ParamSpec> paramByName = new HashMap<>();
    for (SqlMethodModel.ParamSpec p : m.params) {
      paramByName.put(p.javaName(), p);
      body.append(", ");
      String pType = renderType(imports, p.type());
      if (p.nullable()) {
        String nullableAnn = imports.use(TypeInspector.NULLABLE);
        pType = Imports.annotateNullable(pType, nullableAnn);
      }
      body.append(pType).append(" ").append(p.javaName());
    }
    body.append(")");
    if (m.throwsSqlException) {
      body.append(" throws ").append(imports.use(TypeInspector.SQL_EXCEPTION));
    }
    body.append(" {\n");

    String connExpr =
        m.connectionKind == SqlMethodModel.ConnectionKind.TX
            ? m.connectionParamName + ".connection()"
            : m.connectionParamName;
    String argsSuffix = buildArgs(sqlSupport, m.boundJavaParamNames, paramByName);
    String indent = m.throwsSqlException ? "    " : "      ";

    if (!m.throwsSqlException) {
      body.append("    try {\n");
    }

    switch (m.returnKind) {
      case VOID ->
          body.append(indent)
              .append(sqlSupport)
              .append(".execute(")
              .append(connExpr)
              .append(", ")
              .append(m.sqlConstantName)
              .append(argsSuffix)
              .append(");\n");
      case INT_COUNT ->
          body.append(indent)
              .append("return ")
              .append(sqlSupport)
              .append(".execute(")
              .append(connExpr)
              .append(", ")
              .append(m.sqlConstantName)
              .append(argsSuffix)
              .append(");\n");
      case LONG_COUNT ->
          body.append(indent)
              .append("return ")
              .append(sqlSupport)
              .append(".executeLong(")
              .append(connExpr)
              .append(", ")
              .append(m.sqlConstantName)
              .append(argsSuffix)
              .append(");\n");
      case LIST ->
          body.append(indent)
              .append("return ")
              .append(sqlSupport)
              .append(".queryList(")
              .append(connExpr)
              .append(", ")
              .append(m.sqlConstantName)
              .append(", ")
              .append(mapperExpr(imports, sqlSupport, recordFieldNames, m))
              .append(argsSuffix)
              .append(");\n");
      case OPTIONAL ->
          body.append(indent)
              .append("return ")
              .append(sqlSupport)
              .append(".queryOptional(")
              .append(connExpr)
              .append(", \"")
              .append(escapeJava(m.methodName))
              .append("\", ")
              .append(m.sqlConstantName)
              .append(", ")
              .append(mapperExpr(imports, sqlSupport, recordFieldNames, m))
              .append(argsSuffix)
              .append(");\n");
      case NULLABLE_ONE ->
          body.append(indent)
              .append("return ")
              .append(sqlSupport)
              .append(".queryNullable(")
              .append(connExpr)
              .append(", \"")
              .append(escapeJava(m.methodName))
              .append("\", ")
              .append(m.sqlConstantName)
              .append(", ")
              .append(mapperExpr(imports, sqlSupport, recordFieldNames, m))
              .append(argsSuffix)
              .append(");\n");
      case ONE ->
          body.append(indent)
              .append("return ")
              .append(sqlSupport)
              .append(".queryOne(")
              .append(connExpr)
              .append(", \"")
              .append(escapeJava(m.methodName))
              .append("\", ")
              .append(m.sqlConstantName)
              .append(", ")
              .append(mapperExpr(imports, sqlSupport, recordFieldNames, m))
              .append(argsSuffix)
              .append(");\n");
    }

    if (!m.throwsSqlException) {
      String sqlEx = imports.use(TypeInspector.SQL_EXCEPTION);
      body.append("    } catch (").append(sqlEx).append(" e) {\n");
      body.append("      throw ").append(sqlSupport).append(".unchecked(e);\n");
      body.append("    }\n");
    }

    body.append("  }\n");
  }

  private static String buildArgs(
      String sqlSupport,
      List<String> boundNames,
      Map<String, SqlMethodModel.ParamSpec> paramByName) {
    if (boundNames.isEmpty()) {
      return "";
    }
    StringBuilder sb = new StringBuilder();
    for (String name : boundNames) {
      sb.append(", ");
      SqlMethodModel.ParamSpec p = paramByName.get(name);
      if (p == null) {
        sb.append(name);
      } else if (p.collection()) {
        sb.append(sqlSupport).append(".inList(").append(name).append(")");
      } else if (p.enumType()) {
        sb.append(p.nullable() ? "(" + name + " == null ? null : " + name + ".name())" : name + ".name()");
      } else if (p.valueType() != null) {
        String unwrap = name + "." + p.valueType().unwrapMethod() + "()";
        sb.append(p.nullable() ? "(" + name + " == null ? null : " + unwrap + ")" : unwrap);
      } else {
        sb.append(name);
      }
    }
    return sb.toString();
  }

  private static String mapperExpr(
      Imports imports,
      String sqlSupport,
      Map<String, String> recordFieldNames,
      SqlMethodModel m) {
    if (m.recordElement != null) {
      String field = recordFieldNames.get(m.recordElement.getQualifiedName().toString());
      if (field == null) {
        throw new IllegalStateException("Missing mapper for " + m.recordElement.getQualifiedName());
      }
      return field;
    }
    if (m.returnValueType != null) {
      String rawExpr = sqlSupport + "." + m.returnValueType.scalarKind().nonNullReader + "(rs, 1)";
      return "rs -> " + wrapValueExpr(imports, m.returnValueType, rawExpr);
    }
    if (TypeInspector.isEnum(m.elementType)) {
      TypeElement enumEl = (TypeElement) ((DeclaredType) m.elementType).asElement();
      String enumRef = imports.use(enumEl);
      return "rs -> " + sqlSupport + ".getEnum(rs, 1, " + enumRef + ".class)";
    }
    TypeInspector.ScalarKind sk = TypeInspector.scalarKind(m.elementType);
    if (sk != null) {
      return sqlSupport + "." + sk.mapperConstant;
    }
    throw new IllegalStateException("Unsupported SQL return element type: " + m.elementType);
  }

  private static String readComponentExpr(
      Imports imports,
      String packageName,
      String sqlSupport,
      TypeMirror type,
      boolean nullable,
      String colVar) {
    TypeInspector.ScalarKind sk = TypeInspector.scalarKind(type);
    if (sk != null) {
      String reader = nullable ? sk.nullableReader : sk.nonNullReader;
      return sqlSupport + "." + reader + "(row, " + colVar + ")";
    }
    if (TypeInspector.isEnum(type)) {
      TypeElement enumEl = (TypeElement) ((DeclaredType) type).asElement();
      String enumRef = imports.use(enumEl);
      String reader = nullable ? "getEnumOrNull" : "getEnum";
      return sqlSupport + "." + reader + "(row, " + colVar + ", " + enumRef + ".class)";
    }
    TypeInspector.ValueTypeSpec vt = TypeInspector.valueType(type, packageName);
    if (vt != null) {
      String rawExpr = sqlSupport + "." + vt.scalarKind().nonNullReader + "(row, " + colVar + ")";
      return wrapValueExpr(imports, vt, rawExpr);
    }
    throw new IllegalStateException("Unsupported record component type: " + type);
  }

  private static String wrapValueExpr(
      Imports imports, TypeInspector.ValueTypeSpec vt, String rawExpr) {
    String typeRef = imports.use(vt.typeElement());
    if (vt.factoryKind() == TypeInspector.FactoryKind.CONSTRUCTOR) {
      return "new " + typeRef + "(" + rawExpr + ")";
    }
    return typeRef + "." + vt.factoryMethod() + "(" + rawExpr + ")";
  }

  private static String boxedScalarType(
      Imports imports, TypeInspector.ScalarKind kind, String nullableAnn) {
    String base =
        switch (kind) {
          case STRING -> "String";
          case INT -> "Integer";
          case LONG -> "Long";
          case SHORT -> "Short";
          case DOUBLE -> "Double";
          case FLOAT -> "Float";
          case BOOLEAN -> "Boolean";
          case BIG_DECIMAL -> imports.use("java.math.BigDecimal");
          case INSTANT -> imports.use("java.time.Instant");
          case OFFSET_DATE_TIME -> imports.use("java.time.OffsetDateTime");
          case LOCAL_DATE -> imports.use("java.time.LocalDate");
          case LOCAL_DATE_TIME -> imports.use("java.time.LocalDateTime");
          case UUID -> imports.use("java.util.UUID");
          case BYTES -> "byte[]";
        };
    return Imports.annotateNullable(base, nullableAnn);
  }

  private static String renderType(Imports imports, TypeMirror type) {
    return switch (type.getKind()) {
      case VOID -> "void";
      case LONG, INT, DOUBLE, BOOLEAN, SHORT, BYTE, FLOAT, CHAR ->
          type.getKind().name().toLowerCase(Locale.ROOT);
      case ARRAY -> renderType(imports, ((ArrayType) type).getComponentType()) + "[]";
      case DECLARED -> {
        DeclaredType dt = (DeclaredType) type;
        TypeElement te = (TypeElement) dt.asElement();
        String base = imports.use(te);
        List<? extends TypeMirror> args = dt.getTypeArguments();
        if (args.isEmpty()) {
          yield base;
        }
        StringBuilder sb = new StringBuilder(base).append("<");
        for (int i = 0; i < args.size(); i++) {
          if (i > 0) {
            sb.append(", ");
          }
          TypeMirror arg = args.get(i);
          String argStr = renderType(imports, arg);
          if (TypeInspector.hasAnnotation(arg, TypeInspector.NULLABLE)) {
            String nullableAnn = imports.use(TypeInspector.NULLABLE);
            argStr = Imports.annotateNullable(argStr, nullableAnn);
          }
          sb.append(argStr);
        }
        yield sb.append(">").toString();
      }
      default -> type.toString();
    };
  }

  private static String escapeJava(String s) {
    StringBuilder sb = new StringBuilder(s.length() + 16);
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '\\' -> sb.append("\\\\");
        case '"' -> sb.append("\\\"");
        case '\n' -> sb.append("\\n");
        case '\r' -> sb.append("\\r");
        case '\t' -> sb.append("\\t");
        default -> sb.append(c);
      }
    }
    return sb.toString();
  }
}
