package io.logres.seroni.sql.processor;

import io.logres.seroni.sql.processor.TypeInspector.ValueTypeSpec;
import java.util.List;
import javax.lang.model.element.TypeElement;
import javax.lang.model.type.TypeMirror;
import org.jspecify.annotations.Nullable;

/** Intermediate model for one validated method on a {@code @SqlQueries} interface. */
final class SqlMethodModel {

  enum ConnectionKind {
    CONNECTION,
    TX
  }

  enum ReturnKind {
    VOID,
    INT_COUNT,
    LONG_COUNT,
    OPTIONAL,
    LIST,
    NULLABLE_ONE,
    ONE
  }

  record ParamSpec(
      String javaName,
      TypeMirror type,
      boolean nullable,
      boolean collection,
      boolean enumType,
      @Nullable ValueTypeSpec valueType) {}

  final String methodName;
  final String sqlConstantName;
  final String connectionParamName;
  final ConnectionKind connectionKind;
  final List<ParamSpec> params;
  final String rewrittenSql;
  final List<String> boundJavaParamNames;
  final ReturnKind returnKind;
  final TypeMirror returnType;
  final TypeMirror elementType;
  final @Nullable TypeElement recordElement;
  final @Nullable ValueTypeSpec returnValueType;
  final boolean throwsSqlException;

  SqlMethodModel(
      String methodName,
      String sqlConstantName,
      String connectionParamName,
      ConnectionKind connectionKind,
      List<ParamSpec> params,
      String rewrittenSql,
      List<String> boundJavaParamNames,
      ReturnKind returnKind,
      TypeMirror returnType,
      TypeMirror elementType,
      @Nullable TypeElement recordElement,
      @Nullable ValueTypeSpec returnValueType,
      boolean throwsSqlException) {
    this.methodName = methodName;
    this.sqlConstantName = sqlConstantName;
    this.connectionParamName = connectionParamName;
    this.connectionKind = connectionKind;
    this.params = List.copyOf(params);
    this.rewrittenSql = rewrittenSql;
    this.boundJavaParamNames = List.copyOf(boundJavaParamNames);
    this.returnKind = returnKind;
    this.returnType = returnType;
    this.elementType = elementType;
    this.recordElement = recordElement;
    this.returnValueType = returnValueType;
    this.throwsSqlException = throwsSqlException;
  }
}
