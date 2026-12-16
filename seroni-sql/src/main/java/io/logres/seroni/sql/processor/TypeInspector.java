package io.logres.seroni.sql.processor;

import java.util.List;
import javax.lang.model.element.AnnotationMirror;
import javax.lang.model.element.Element;
import javax.lang.model.element.ElementKind;
import javax.lang.model.element.ExecutableElement;
import javax.lang.model.element.Modifier;
import javax.lang.model.element.RecordComponentElement;
import javax.lang.model.element.TypeElement;
import javax.lang.model.type.ArrayType;
import javax.lang.model.type.DeclaredType;
import javax.lang.model.type.TypeKind;
import javax.lang.model.type.TypeMirror;
import javax.lang.model.util.Elements;
import javax.lang.model.util.Types;
import org.jspecify.annotations.Nullable;

/** Inspects Java types via {@code javax.lang.model} for SQL parameter binding and row mapping. */
final class TypeInspector {

  static final String SQL_QUERIES = "io.logres.seroni.database.sql.SqlQueries";
  static final String SQL = "io.logres.seroni.database.sql.Sql";
  static final String SQL_FILE = "io.logres.seroni.database.sql.SqlFile";
  static final String SQL_STATEMENT = "io.logres.seroni.database.sql.SqlStatement";
  static final String SQL_ROW_MAPPER = "io.logres.seroni.database.sql.SqlRowMapper";
  static final String SQL_SUPPORT = "io.logres.seroni.database.sql.SqlSupport";
  static final String CONNECTION = "java.sql.Connection";
  static final String TX = "io.logres.seroni.usecase.Tx";
  static final String SQL_EXCEPTION = "java.sql.SQLException";
  static final String RESULT_SET = "java.sql.ResultSet";
  static final String LIST = "java.util.List";
  static final String OPTIONAL = "java.util.Optional";
  static final String COLLECTION = "java.util.Collection";
  static final String NULL_MARKED = "org.jspecify.annotations.NullMarked";
  static final String NULLABLE = "org.jspecify.annotations.Nullable";

  private TypeInspector() {}

  enum ScalarKind {
    STRING("getString", "getStringOrNull", "STRING_MAPPER"),
    INT("getInt", "getIntOrNull", "INT_MAPPER"),
    LONG("getLong", "getLongOrNull", "LONG_MAPPER"),
    SHORT("getShort", "getShortOrNull", "SHORT_MAPPER"),
    DOUBLE("getDouble", "getDoubleOrNull", "DOUBLE_MAPPER"),
    FLOAT("getFloat", "getFloatOrNull", "FLOAT_MAPPER"),
    BOOLEAN("getBoolean", "getBooleanOrNull", "BOOLEAN_MAPPER"),
    BIG_DECIMAL("getBigDecimal", "getBigDecimalOrNull", "DECIMAL_MAPPER"),
    INSTANT("getInstant", "getInstantOrNull", "INSTANT_MAPPER"),
    OFFSET_DATE_TIME("getOffsetDateTime", "getOffsetDateTimeOrNull", "OFFSET_DATE_TIME_MAPPER"),
    LOCAL_DATE("getLocalDate", "getLocalDateOrNull", "LOCAL_DATE_MAPPER"),
    LOCAL_DATE_TIME("getLocalDateTime", "getLocalDateTimeOrNull", "LOCAL_DATE_TIME_MAPPER"),
    UUID("getUuid", "getUuidOrNull", "UUID_MAPPER"),
    BYTES("getBytes", "getBytesOrNull", "BYTES_MAPPER");

    final String nonNullReader;
    final String nullableReader;
    final String mapperConstant;

    ScalarKind(String nonNullReader, String nullableReader, String mapperConstant) {
      this.nonNullReader = nonNullReader;
      this.nullableReader = nullableReader;
      this.mapperConstant = mapperConstant;
    }
  }

  enum FactoryKind {
    CONSTRUCTOR,
    STATIC_METHOD
  }

  /**
   * A domain single-value wrapper type (such as {@code record OrderId(String value)} or a value
   * class with {@code of}/{@code parse} and {@code value()}/{@code toString()}).
   */
  record ValueTypeSpec(
      TypeElement typeElement,
      ScalarKind scalarKind,
      String unwrapMethod,
      FactoryKind factoryKind,
      @Nullable String factoryMethod) {}

  static @Nullable ScalarKind scalarKind(TypeMirror type) {
    return switch (type.getKind()) {
      case INT -> ScalarKind.INT;
      case LONG -> ScalarKind.LONG;
      case SHORT -> ScalarKind.SHORT;
      case DOUBLE -> ScalarKind.DOUBLE;
      case FLOAT -> ScalarKind.FLOAT;
      case BOOLEAN -> ScalarKind.BOOLEAN;
      case ARRAY ->
          ((ArrayType) type).getComponentType().getKind() == TypeKind.BYTE
              ? ScalarKind.BYTES
              : null;
      case DECLARED -> {
        TypeElement el = (TypeElement) ((DeclaredType) type).asElement();
        yield switch (el.getQualifiedName().toString()) {
          case "java.lang.String" -> ScalarKind.STRING;
          case "java.lang.Integer" -> ScalarKind.INT;
          case "java.lang.Long" -> ScalarKind.LONG;
          case "java.lang.Short" -> ScalarKind.SHORT;
          case "java.lang.Double" -> ScalarKind.DOUBLE;
          case "java.lang.Float" -> ScalarKind.FLOAT;
          case "java.lang.Boolean" -> ScalarKind.BOOLEAN;
          case "java.math.BigDecimal" -> ScalarKind.BIG_DECIMAL;
          case "java.time.Instant" -> ScalarKind.INSTANT;
          case "java.time.OffsetDateTime" -> ScalarKind.OFFSET_DATE_TIME;
          case "java.time.LocalDate" -> ScalarKind.LOCAL_DATE;
          case "java.time.LocalDateTime" -> ScalarKind.LOCAL_DATE_TIME;
          case "java.util.UUID" -> ScalarKind.UUID;
          default -> null;
        };
      }
      default -> null;
    };
  }

  static boolean isEnum(TypeMirror type) {
    return type.getKind() == TypeKind.DECLARED
        && ((DeclaredType) type).asElement().getKind() == ElementKind.ENUM;
  }

  static boolean isRecord(TypeMirror type) {
    return type.getKind() == TypeKind.DECLARED
        && ((DeclaredType) type).asElement().getKind() == ElementKind.RECORD;
  }

  /**
   * Checks whether {@code type} is a domain single-value type: either a 1-component Java {@code
   * record} whose component is a supported scalar, or a class with a static {@code of(T)} / {@code
   * parse(T)} factory returning itself.
   */
  static @Nullable ValueTypeSpec valueType(TypeMirror type, String targetPackage) {
    if (type.getKind() != TypeKind.DECLARED) {
      return null;
    }
    DeclaredType dt = (DeclaredType) type;
    if (!dt.getTypeArguments().isEmpty()) {
      return null;
    }
    TypeElement el = (TypeElement) dt.asElement();
    if (el.getKind() == ElementKind.RECORD) {
      List<? extends RecordComponentElement> comps = el.getRecordComponents();
      if (comps.size() != 1) {
        return null;
      }
      RecordComponentElement comp = comps.getFirst();
      ScalarKind sk = scalarKind(comp.asType());
      if (sk == null) {
        return null;
      }
      String unwrap = comp.getSimpleName().toString();
      if (hasAccessibleCanonicalConstructor(el, targetPackage)) {
        return new ValueTypeSpec(el, sk, unwrap, FactoryKind.CONSTRUCTOR, null);
      }
      String factory = findStaticFactory(el, sk, targetPackage);
      if (factory != null) {
        return new ValueTypeSpec(el, sk, unwrap, FactoryKind.STATIC_METHOD, factory);
      }
      return null;
    }
    if (el.getKind() == ElementKind.CLASS && !el.getModifiers().contains(Modifier.ABSTRACT)) {
      for (Element enclosed : el.getEnclosedElements()) {
        if (enclosed.getKind() != ElementKind.METHOD) {
          continue;
        }
        ExecutableElement m = (ExecutableElement) enclosed;
        if (!m.getModifiers().contains(Modifier.STATIC)
            || !isAccessible(m, el, targetPackage)
            || m.getParameters().size() != 1) {
          continue;
        }
        String mName = m.getSimpleName().toString();
        if (!"of".equals(mName) && !"parse".equals(mName)) {
          continue;
        }
        if (!isSameTypeElement(m.getReturnType(), el)) {
          continue;
        }
        ScalarKind sk = scalarKind(m.getParameters().getFirst().asType());
        if (sk == null) {
          continue;
        }
        String unwrap = findUnwrapMethod(el, sk, targetPackage);
        if (unwrap != null) {
          return new ValueTypeSpec(el, sk, unwrap, FactoryKind.STATIC_METHOD, mName);
        }
      }
    }
    return null;
  }

  private static boolean hasAccessibleCanonicalConstructor(TypeElement recordEl, String targetPkg) {
    int compCount = recordEl.getRecordComponents().size();
    for (Element enclosed : recordEl.getEnclosedElements()) {
      if (enclosed.getKind() == ElementKind.CONSTRUCTOR) {
        ExecutableElement ctor = (ExecutableElement) enclosed;
        if (ctor.getParameters().size() == compCount && isAccessible(ctor, recordEl, targetPkg)) {
          return true;
        }
      }
    }
    return false;
  }

  private static @Nullable String findStaticFactory(
      TypeElement el, ScalarKind expectedArg, String targetPkg) {
    for (String candidate : List.of("of", "parse")) {
      for (Element enclosed : el.getEnclosedElements()) {
        if (enclosed.getKind() != ElementKind.METHOD) {
          continue;
        }
        ExecutableElement m = (ExecutableElement) enclosed;
        if (m.getModifiers().contains(Modifier.STATIC)
            && isAccessible(m, el, targetPkg)
            && m.getSimpleName().contentEquals(candidate)
            && m.getParameters().size() == 1
            && isSameTypeElement(m.getReturnType(), el)
            && scalarKind(m.getParameters().getFirst().asType()) == expectedArg) {
          return candidate;
        }
      }
    }
    return null;
  }

  private static @Nullable String findUnwrapMethod(
      TypeElement el, ScalarKind expectedRet, String targetPkg) {
    for (Element enclosed : el.getEnclosedElements()) {
      if (enclosed.getKind() != ElementKind.METHOD) {
        continue;
      }
      ExecutableElement m = (ExecutableElement) enclosed;
      if (!m.getModifiers().contains(Modifier.STATIC)
          && isAccessible(m, el, targetPkg)
          && m.getParameters().isEmpty()
          && m.getSimpleName().contentEquals("value")
          && scalarKind(m.getReturnType()) == expectedRet) {
        return "value";
      }
    }
    return expectedRet == ScalarKind.STRING ? "toString" : null;
  }

  private static boolean isAccessible(Element member, TypeElement owner, String targetPkg) {
    if (member.getModifiers().contains(Modifier.PUBLIC)) {
      return true;
    }
    if (member.getModifiers().contains(Modifier.PRIVATE)) {
      return false;
    }
    return Imports.packageOf(owner).equals(targetPkg);
  }

  private static boolean isSameTypeElement(TypeMirror mirror, TypeElement expected) {
    return mirror.getKind() == TypeKind.DECLARED
        && ((TypeElement) ((DeclaredType) mirror).asElement())
            .getQualifiedName()
            .contentEquals(expected.getQualifiedName());
  }

  static boolean isDeclared(TypeMirror type, String qualifiedName) {
    return type.getKind() == TypeKind.DECLARED
        && ((TypeElement) ((DeclaredType) type).asElement())
            .getQualifiedName()
            .contentEquals(qualifiedName);
  }

  static boolean isCollection(Elements elements, Types types, TypeMirror type) {
    if (type.getKind() != TypeKind.DECLARED) {
      return false;
    }
    TypeElement col = elements.getTypeElement(COLLECTION);
    return col != null && types.isAssignable(types.erasure(type), types.erasure(col.asType()));
  }

  static boolean isSupportedComponentType(TypeMirror type, String targetPkg) {
    return scalarKind(type) != null || isEnum(type) || valueType(type, targetPkg) != null;
  }

  static boolean isSupportedParamType(
      Elements elements, Types types, TypeMirror type, String targetPkg) {
    if (scalarKind(type) != null || isEnum(type) || valueType(type, targetPkg) != null) {
      return true;
    }
    if (isCollection(elements, types, type)) {
      List<? extends TypeMirror> args = ((DeclaredType) type).getTypeArguments();
      if (args.isEmpty()) {
        return true;
      }
      TypeMirror elem = args.getFirst();
      if (elem.getKind() == TypeKind.WILDCARD) {
        return true;
      }
      return scalarKind(elem) != null || isEnum(elem) || valueType(elem, targetPkg) != null;
    }
    return false;
  }

  static @Nullable AnnotationMirror findAnnotation(Element element, String qualifiedName) {
    for (AnnotationMirror am : element.getAnnotationMirrors()) {
      if (((TypeElement) am.getAnnotationType().asElement())
          .getQualifiedName()
          .contentEquals(qualifiedName)) {
        return am;
      }
    }
    return null;
  }

  static boolean hasAnnotation(TypeMirror type, String qualifiedName) {
    for (AnnotationMirror am : type.getAnnotationMirrors()) {
      if (((TypeElement) am.getAnnotationType().asElement())
          .getQualifiedName()
          .contentEquals(qualifiedName)) {
        return true;
      }
    }
    return false;
  }

  static boolean isNullable(Element element, TypeMirror type) {
    return hasAnnotation(type, NULLABLE) || findAnnotation(element, NULLABLE) != null;
  }

  static boolean isNullableComponent(RecordComponentElement comp) {
    return isNullable(comp, comp.asType())
        || (comp.getAccessor() != null && hasAnnotation(comp.getAccessor().getReturnType(), NULLABLE));
  }

  static String annotationString(
      Elements elements, @Nullable AnnotationMirror am, String memberName) {
    if (am == null) {
      return "";
    }
    for (var entry : elements.getElementValuesWithDefaults(am).entrySet()) {
      if (entry.getKey().getSimpleName().contentEquals(memberName)) {
        Object val = entry.getValue().getValue();
        return val instanceof String s ? s : "";
      }
    }
    return "";
  }

  static boolean throwsSqlException(Elements elements, Types types, ExecutableElement method) {
    TypeElement sqlEx = elements.getTypeElement(SQL_EXCEPTION);
    if (sqlEx == null) {
      return false;
    }
    TypeMirror sqlExType = sqlEx.asType();
    for (TypeMirror thrown : method.getThrownTypes()) {
      if (types.isAssignable(sqlExType, thrown)) {
        return true;
      }
    }
    return false;
  }
}
