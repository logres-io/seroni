package io.logres.seroni.sql.processor;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import javax.lang.model.element.Element;
import javax.lang.model.element.NestingKind;
import javax.lang.model.element.PackageElement;
import javax.lang.model.element.TypeElement;

/** Tracks imports for a generated Java file, avoiding unused imports and simple-name collisions. */
final class Imports {

  private final String currentPackage;
  private final Map<String, String> simpleToQualified = new LinkedHashMap<>();

  Imports(String currentPackage) {
    this.currentPackage = currentPackage;
  }

  String use(String qualifiedTopLevel) {
    int dot = qualifiedTopLevel.lastIndexOf('.');
    String pkg = dot < 0 ? "" : qualifiedTopLevel.substring(0, dot);
    String simple = dot < 0 ? qualifiedTopLevel : qualifiedTopLevel.substring(dot + 1);
    if ("java.lang".equals(pkg) || currentPackage.equals(pkg)) {
      String existing = simpleToQualified.get(simple);
      if (existing == null || existing.equals(qualifiedTopLevel)) {
        return simple;
      }
      return qualifiedTopLevel;
    }
    String existing = simpleToQualified.get(simple);
    if (existing == null) {
      simpleToQualified.put(simple, qualifiedTopLevel);
      return simple;
    }
    if (existing.equals(qualifiedTopLevel)) {
      return simple;
    }
    return qualifiedTopLevel;
  }

  String use(TypeElement type) {
    if (type.getNestingKind() == NestingKind.TOP_LEVEL) {
      return use(type.getQualifiedName().toString());
    }
    List<String> chain = new ArrayList<>();
    Element cursor = type;
    while (cursor instanceof TypeElement te) {
      chain.add(te.getSimpleName().toString());
      if (te.getNestingKind() == NestingKind.TOP_LEVEL) {
        String topRef = use(te.getQualifiedName().toString());
        StringBuilder sb = new StringBuilder(topRef);
        for (int i = chain.size() - 2; i >= 0; i--) {
          sb.append('.').append(chain.get(i));
        }
        return sb.toString();
      }
      cursor = te.getEnclosingElement();
    }
    return type.getQualifiedName().toString();
  }

  /**
   * Formats a JSpecify {@code @Nullable} type-use annotation in the valid Java syntactic position
   * (immediately before the simple type name, or before {@code []} for arrays).
   */
  static String annotateNullable(String typeRef, String nullableSimple) {
    if (typeRef.endsWith("[]")) {
      return typeRef.substring(0, typeRef.length() - 2) + " @" + nullableSimple + " []";
    }
    int genericStart = typeRef.indexOf('<');
    String head = genericStart >= 0 ? typeRef.substring(0, genericStart) : typeRef;
    String tail = genericStart >= 0 ? typeRef.substring(genericStart) : "";
    int lastDot = head.lastIndexOf('.');
    if (lastDot < 0) {
      return "@" + nullableSimple + " " + head + tail;
    }
    return head.substring(0, lastDot + 1)
        + "@"
        + nullableSimple
        + " "
        + head.substring(lastDot + 1)
        + tail;
  }

  List<String> lines() {
    List<String> sorted = new ArrayList<>(simpleToQualified.values());
    Collections.sort(sorted);
    List<String> out = new ArrayList<>(sorted.size());
    for (String qn : sorted) {
      out.add("import " + qn + ";");
    }
    return out;
  }

  static String packageOf(TypeElement type) {
    Element e = type;
    while (e != null && !(e instanceof PackageElement)) {
      e = e.getEnclosingElement();
    }
    if (e instanceof PackageElement pkg && !pkg.isUnnamed()) {
      return pkg.getQualifiedName().toString();
    }
    return "";
  }
}
