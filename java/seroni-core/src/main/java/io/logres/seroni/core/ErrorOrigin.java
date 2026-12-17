package io.logres.seroni.core;

import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * Where an error was made: the method and the line that called its constructor or factory
 * (tracing contract, section 9 rule 7). It is code, never data, and it is for the log: it is not
 * part of an error's message, its details or the HTTP envelope.
 *
 * @param function the method with its class and the last element of the class's package, for
 *     example {@code orders.CancelOrder.execute}
 * @param file the source file's name, or the empty string when the class was compiled without it
 * @param line the line in {@code file}, or zero or less when it is not known
 */
public record ErrorOrigin(String function, String file, int line) {

  private static final StackWalker WALKER =
      StackWalker.getInstance(StackWalker.Option.RETAIN_CLASS_REFERENCE);

  /**
   * The first method on the calling thread's stack, above the caller of this one, that does not
   * belong to one of the given types (or to a subtype of one). An error type calls it from its
   * constructor with itself, and a class of factories with itself and the error type, so the origin
   * is the code that asked for the error and not the code that built it.
   *
   * <pre>{@code
   * this.origin = ErrorOrigin.outside(ImportException.class);
   * }</pre>
   *
   * @param factories the types whose own frames are skipped
   * @return the origin, or null when every frame belongs to them
   */
  public static @Nullable ErrorOrigin outside(Class<?>... factories) {
    Optional<ErrorOrigin> found =
        WALKER.walk(
            frames ->
                frames
                    .filter(frame -> !belongs(frame.getDeclaringClass(), factories))
                    .findFirst()
                    .map(ErrorOrigin::of));
    return found.orElse(null);
  }

  private static boolean belongs(Class<?> declaring, Class<?>[] factories) {
    if (declaring == ErrorOrigin.class) {
      return true;
    }
    for (Class<?> factory : factories) {
      if (factory.isAssignableFrom(declaring)) {
        return true;
      }
    }
    return false;
  }

  private static ErrorOrigin of(StackWalker.StackFrame frame) {
    String type = frame.getClassName();
    int lastDot = type.lastIndexOf('.');
    if (lastDot > 0) {
      // keep the last element of the package: com.acme.orders.CancelOrder is orders.CancelOrder
      int packageDot = type.lastIndexOf('.', lastDot - 1);
      type = type.substring(packageDot + 1);
    }
    String file = frame.getFileName();
    return new ErrorOrigin(type + "." + frame.getMethodName(), file == null ? "" : file, frame.getLineNumber());
  }

  /**
   * The origin as a log line carries it: {@code orders.CancelOrder.execute (CancelOrder.java:41)}.
   *
   * @return the text
   */
  @Override
  public String toString() {
    if (file.isEmpty()) {
      return function;
    }
    return line > 0 ? function + " (" + file + ":" + line + ")" : function + " (" + file + ")";
  }
}
