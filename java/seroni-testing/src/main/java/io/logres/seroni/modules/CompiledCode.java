package io.logres.seroni.modules;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.lang.classfile.Annotation;
import java.lang.classfile.AnnotationValue;
import java.lang.classfile.Attributes;
import java.lang.classfile.AttributedElement;
import java.lang.classfile.ClassFile;
import java.lang.classfile.ClassModel;
import java.lang.classfile.CodeElement;
import java.lang.classfile.CodeModel;
import java.lang.classfile.MethodModel;
import java.lang.classfile.constantpool.ClassEntry;
import java.lang.classfile.constantpool.PoolEntry;
import java.lang.classfile.constantpool.StringEntry;
import java.lang.classfile.constantpool.Utf8Entry;
import java.lang.classfile.instruction.ConstantInstruction;
import java.lang.classfile.instruction.InvokeDynamicInstruction;
import java.lang.classfile.instruction.LineNumber;
import java.lang.constant.ConstantDesc;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * What the check reads of the code.
 *
 * @param units the packages' directories, "." for the unnamed package
 * @param imports the uses of one unit by another
 * @param literals the strings of the handwritten classes
 */
record CompiledCode(Set<String> units, Set<Import> imports, List<Literal> literals) {

  private static final Pattern IN_DESCRIPTOR =
      Pattern.compile("L([^;<>:.\\[()]+)(?=[;<.])");

  record Import(String from, String to) {}

  /** A string of a source file; {@code line} is 0 where the class file does not say. */
  record Literal(String unit, String file, String text, int line) {}

  /**
   * Reads the classes under {@code classes}. Strings are read only of a class whose source file is
   * under {@code handwritten}: generated classes repeat the {@code .sql} files and the annotations
   * they were generated from.
   */
  static CompiledCode read(Path classes, Path handwritten) {
    List<Path> files = List.of();
    if (Files.isDirectory(classes)) {
      try (Stream<Path> walk = Files.walk(classes)) {
        files =
            walk.filter(f -> f.toString().endsWith(".class"))
                .filter(f -> !f.endsWith("package-info.class") && !f.endsWith("module-info.class"))
                .filter(f -> !classes.relativize(f).startsWith("META-INF"))
                .sorted()
                .toList();
      } catch (IOException e) {
        throw new UncheckedIOException(e);
      }
    }
    if (files.isEmpty()) {
      throw new IllegalStateException(
          "no compiled classes in " + classes.toAbsolutePath() + ": compile the application first");
    }
    ClassFile format = ClassFile.of();
    // internal name of each of the application's classes to its unit
    Map<String, String> unitOf = new HashMap<>();
    Map<String, ClassModel> models = new LinkedHashMap<>();
    Set<String> units = new TreeSet<>();
    for (Path file : files) {
      ClassModel model;
      try {
        model = format.parse(Files.readAllBytes(file));
      } catch (IOException e) {
        throw new UncheckedIOException(e);
      }
      String name = model.thisClass().asInternalName();
      int slash = name.lastIndexOf('/');
      String unit = slash < 0 ? "." : name.substring(0, slash);
      unitOf.put(name, unit);
      models.put(name, model);
      units.add(unit);
    }
    Set<Import> imports = new HashSet<>();
    List<Literal> literals = new ArrayList<>();
    for (var entry : models.entrySet()) {
      ClassModel model = entry.getValue();
      String from = unitOf.getOrDefault(entry.getKey(), ".");
      for (String referenced : references(model)) {
        String to = unitOf.get(referenced);
        if (to != null && !to.equals(from)) {
          imports.add(new Import(from, to));
        }
      }
      String source =
          model
              .findAttribute(Attributes.sourceFile())
              .map(a -> a.sourceFile().stringValue())
              .orElse("");
      String path = from.equals(".") ? source : from + "/" + source;
      if (!source.isEmpty() && Files.isRegularFile(handwritten.resolve(path))) {
        strings(model).forEach((text, line) -> literals.add(new Literal(from, path, text, line)));
      }
    }
    return new CompiledCode(units, imports, literals);
  }

  /**
   * Every class the class names. The constant pool holds them all: class entries for what the code
   * uses, and as text the descriptors, generic signatures and annotation types, where a class reads
   * {@code Lpackage/Name;}.
   */
  private static Set<String> references(ClassModel model) {
    Set<String> names = new HashSet<>();
    for (PoolEntry entry : model.constantPool()) {
      if (entry instanceof ClassEntry named) {
        String name = named.asInternalName();
        if (!name.startsWith("[")) {
          names.add(name);
        }
      } else if (entry instanceof Utf8Entry text) {
        Matcher matcher = IN_DESCRIPTOR.matcher(text.stringValue());
        while (matcher.find()) {
          names.add(matcher.group(1));
        }
      }
    }
    return names;
  }

  /** The strings of a class, each once, with the first line that loads it. */
  private static Map<String, Integer> strings(ClassModel model) {
    Map<String, Integer> out = new LinkedHashMap<>();
    for (MethodModel method : model.methods()) {
      method.findAttribute(Attributes.code()).ifPresent(code -> loaded(code, out));
      annotated(method, out);
    }
    model.fields().forEach(field -> annotated(field, out));
    annotated(model, out);
    // the strings no instruction loads, such as the value of an unused constant
    for (PoolEntry entry : model.constantPool()) {
      if (entry instanceof StringEntry string) {
        add(out, string.stringValue(), 0);
      }
    }
    return out;
  }

  private static void loaded(CodeModel code, Map<String, Integer> out) {
    int line = 0;
    for (CodeElement element : code) {
      switch (element) {
        case LineNumber number -> line = number.line();
        case ConstantInstruction constant -> {
          if (constant.constantValue() instanceof String text) {
            add(out, text, line);
          }
        }
        // a concatenation with a variable: the recipe holds the literal parts
        case InvokeDynamicInstruction dynamic -> {
          for (ConstantDesc argument : dynamic.bootstrapArgs()) {
            if (argument instanceof String text) {
              add(out, text, line);
            }
          }
        }
        default -> {}
      }
    }
  }

  private static void annotated(AttributedElement element, Map<String, Integer> out) {
    Stream.concat(
            element.findAttribute(Attributes.runtimeVisibleAnnotations()).stream()
                .flatMap(a -> a.annotations().stream()),
            element.findAttribute(Attributes.runtimeInvisibleAnnotations()).stream()
                .flatMap(a -> a.annotations().stream()))
        .forEach(annotation -> values(annotation, out));
  }

  private static void values(Annotation annotation, Map<String, Integer> out) {
    annotation.elements().forEach(e -> value(e.value(), out));
  }

  private static void value(AnnotationValue value, Map<String, Integer> out) {
    switch (value) {
      case AnnotationValue.OfString text -> add(out, text.stringValue(), 0);
      case AnnotationValue.OfArray array -> array.values().forEach(v -> value(v, out));
      case AnnotationValue.OfAnnotation nested -> values(nested.annotation(), out);
      default -> {}
    }
  }

  private static void add(Map<String, Integer> out, String text, int line) {
    // \u0001 and \u0002 stand for the variable parts of a concatenation's recipe
    out.putIfAbsent(text.replace('\u0001', ' ').replace('\u0002', ' '), line);
  }
}
