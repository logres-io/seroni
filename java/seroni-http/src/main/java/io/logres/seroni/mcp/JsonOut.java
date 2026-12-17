package io.logres.seroni.mcp;

import java.util.Map;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Reads and writes the endpoint's JSON. Objects keep the order their members were added in. Written
 * text is compact on the wire and, for the {@code mcp-tools} command, indented with one tab per
 * level and {@code "name": value}, as the Go adapter writes it, so the two languages commit the same
 * bytes. Strings escape only {@code "}, {@code \} and control characters.
 */
final class JsonOut {

  /** Refuses a duplicate member name, and keeps a decimal number's digits. */
  static final JsonMapper MAPPER =
      JsonMapper.builder()
          .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
          .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS)
          .build();

  private static final char[] HEX = "0123456789abcdef".toCharArray();

  private JsonOut() {}

  static ObjectNode object() {
    return JsonNodeFactory.instance.objectNode();
  }

  static String compact(JsonNode node) {
    StringBuilder sb = new StringBuilder();
    write(sb, node, -1);
    return sb.toString();
  }

  /** Indented with tabs, ending with a newline. */
  static String indented(JsonNode node) {
    StringBuilder sb = new StringBuilder();
    write(sb, node, 0);
    return sb.append('\n').toString();
  }

  /** depth is -1 for compact output. */
  private static void write(StringBuilder sb, JsonNode node, int depth) {
    if (node.isObject()) {
      if (node.isEmpty()) {
        sb.append("{}");
        return;
      }
      sb.append('{');
      boolean first = true;
      for (Map.Entry<String, JsonNode> e : node.properties()) {
        if (!first) {
          sb.append(',');
        }
        first = false;
        newline(sb, depth, 1);
        string(sb, e.getKey());
        sb.append(depth < 0 ? ":" : ": ");
        write(sb, e.getValue(), depth < 0 ? -1 : depth + 1);
      }
      newline(sb, depth, 0);
      sb.append('}');
    } else if (node.isArray()) {
      if (node.isEmpty()) {
        sb.append("[]");
        return;
      }
      sb.append('[');
      boolean first = true;
      for (JsonNode item : node) {
        if (!first) {
          sb.append(',');
        }
        first = false;
        newline(sb, depth, 1);
        write(sb, item, depth < 0 ? -1 : depth + 1);
      }
      newline(sb, depth, 0);
      sb.append(']');
    } else if (node.isString()) {
      string(sb, node.asString());
    } else if (node.isNull()) {
      sb.append("null");
    } else if (node.isBoolean()) {
      sb.append(node.booleanValue());
    } else if (node.isNumber()) {
      sb.append(node.numberValue());
    } else {
      throw new IllegalArgumentException("not a JSON value: " + node.getNodeType());
    }
  }

  private static void newline(StringBuilder sb, int depth, int extra) {
    if (depth < 0) {
      return;
    }
    sb.append('\n');
    sb.append("\t".repeat(depth + extra));
  }

  static void string(StringBuilder sb, String s) {
    sb.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> sb.append("\\\"");
        case '\\' -> sb.append("\\\\");
        case '\b' -> sb.append("\\b");
        case '\f' -> sb.append("\\f");
        case '\n' -> sb.append("\\n");
        case '\r' -> sb.append("\\r");
        case '\t' -> sb.append("\\t");
        default -> {
          if (c < 0x20 || (Character.isSurrogate(c) && !paired(s, i))) {
            sb.append("\\u").append(HEX[c >> 12 & 0xf]).append(HEX[c >> 8 & 0xf]).append(HEX[c >> 4 & 0xf]).append(HEX[c & 0xf]);
          } else {
            sb.append(c);
          }
        }
      }
    }
    sb.append('"');
  }

  /** Whether the surrogate at i is half of a valid pair. */
  private static boolean paired(String s, int i) {
    char c = s.charAt(i);
    if (Character.isHighSurrogate(c)) {
      return i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1));
    }
    return i > 0 && Character.isHighSurrogate(s.charAt(i - 1));
  }
}
