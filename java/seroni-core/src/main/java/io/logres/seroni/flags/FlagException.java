package io.logres.seroni.flags;

/** Typed runtime exception thrown by flag managers and drivers. */
public final class FlagException extends RuntimeException {

  public enum Kind {
    NOT_FOUND,
    LOCKED,
    OPERATORS_ONLY,
    VALIDATION,
    CONFLICT,
    READ_ONLY,
    UNAVAILABLE
  }

  private final Kind kind;

  public FlagException(Kind kind, String message) {
    super(message);
    this.kind = kind;
  }

  public FlagException(Kind kind, String message, Throwable cause) {
    super(message, cause);
    this.kind = kind;
  }

  public Kind kind() {
    return kind;
  }

  public static FlagException notFound(String key) {
    return new FlagException(Kind.NOT_FOUND, "flag not found: " + key);
  }

  public static FlagException locked(String message) {
    return new FlagException(Kind.LOCKED, message);
  }

  public static FlagException operatorsOnly(String message) {
    return new FlagException(Kind.OPERATORS_ONLY, message);
  }

  public static FlagException validation(String message) {
    return new FlagException(Kind.VALIDATION, message);
  }

  public static FlagException unavailable(String message, Throwable cause) {
    return new FlagException(Kind.UNAVAILABLE, message, cause);
  }
}
