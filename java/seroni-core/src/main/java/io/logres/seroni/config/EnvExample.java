package io.logres.seroni.config;

import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * The commented {@code .env.example} of an application (env-files contract, section 9): every
 * declared setting as a commented {@code NAME=value} line, written by {@code config-schema --env}.
 */
public final class EnvExample {

  private EnvExample() {}

  /**
   * Writes every declared setting as a commented {@code .env} line: the description, type, default
   * and legacy names in the comment above it, and the line itself commented out so that copying the
   * file to {@code .env} sets nothing by accident. A secret is left empty and marked: it belongs in
   * {@code .env.local} or the environment. Settings are in key order.
   *
   * @param declarations the declared settings
   * @return the text of the file
   */
  public static String write(List<Declaration> declarations) {
    List<Declaration> sorted = new ArrayList<>(declarations);
    sorted.sort(Comparator.comparing(d -> d.setting().key()));
    StringBuilder sb = new StringBuilder();
    sb.append("# Every setting of this application as a NAME=value line, written by the config-schema --env command.\n");
    sb.append("# Copy the lines you need to .env (values for a developer's machine) or .env.local (secrets and personal\n");
    sb.append("# overrides); both are read only when APP_ENV is local or test. A deployment sets environment variables.\n");
    for (Declaration d : sorted) {
      Setting<?> s = d.setting();
      sb.append('\n');
      if (!s.description().isEmpty()) {
        sb.append("# ").append(s.description()).append('\n');
      }
      StringBuilder info = new StringBuilder("Type: ").append(s.type().describe()).append('.');
      String text = defaultText(s);
      if (s.isSecret()) {
        info.append(" Secret: give it in .env.local or the environment, never in .env.");
      } else if (s.defaultValue() != null) {
        info.append(" Default: ").append(text.isEmpty() ? "empty" : text).append('.');
      }
      if (s.required()) {
        info.append(" Required.");
      }
      sb.append("# ").append(info).append('\n');
      if (!s.legacyKeys().isEmpty()) {
        sb.append("# Also read as: ").append(String.join(", ", s.legacyEnvNames())).append(".\n");
      }
      sb.append("# ").append(s.envName()).append('=');
      if (!s.isSecret() && s.defaultValue() != null) {
        sb.append(quote(text));
      }
      sb.append('\n');
    }
    return sb.toString();
  }

  /** The text of a setting's default as a value in a file; empty when it has none. */
  static String defaultText(Setting<?> s) {
    Object v = s.defaultValue();
    if (v == null || s.isSecret()) {
      return "";
    }
    return switch (v) {
      case List<?> list -> String.join(",", list.stream().map(String::valueOf).toList());
      case URI uri -> uri.toString();
      case Duration d -> duration(d);
      case Enum<?> e -> e.name();
      default -> String.valueOf(v);
    };
  }

  /** A duration in the largest whole unit among h, m, s and ms; ISO-8601 when it is finer. */
  private static String duration(Duration d) {
    if (d.isZero()) {
      return "0s";
    }
    if (d.getNano() % 1_000_000 != 0) {
      return d.toString();
    }
    long millis = d.toMillis();
    if (millis % 3_600_000 == 0) {
      return millis / 3_600_000 + "h";
    }
    if (millis % 60_000 == 0) {
      return millis / 60_000 + "m";
    }
    if (millis % 1000 == 0) {
      return millis / 1000 + "s";
    }
    return millis + "ms";
  }

  /** Quotes a value when the {@code .env} format needs it: a # or a quote in it, or blanks at an end. */
  private static String quote(String v) {
    boolean plain = v.equals(v.strip()) && v.chars().noneMatch(c -> "#\"'\\\n".indexOf(c) >= 0);
    if (v.isEmpty() || plain) {
      return v;
    }
    return "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\"";
  }
}
