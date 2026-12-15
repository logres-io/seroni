package io.logres.seroni.longrun;

import com.fasterxml.jackson.annotation.JsonInclude;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.SerializationFeature;
import tools.jackson.databind.cfg.DateTimeFeature;
import tools.jackson.databind.json.JsonMapper;

/**
 * The JSON of the stored values (parameters, checkpoint, result, progress detail): map keys sorted,
 * so that a value is written the same way twice, as Go's deterministic encoding does; instants as
 * text; unknown properties ignored when read, as Go's decoder ignores them.
 */
final class LongRunJson {

  static final JsonMapper MAPPER =
      JsonMapper.builder()
          .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
          .disable(DateTimeFeature.WRITE_DATES_AS_TIMESTAMPS)
          .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
          .disable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
          .changeDefaultPropertyInclusion(
              v -> JsonInclude.Value.construct(JsonInclude.Include.NON_NULL, JsonInclude.Include.USE_DEFAULTS))
          .build();

  private LongRunJson() {}

  /** A value as JSON text. */
  static String encode(Object value) throws JacksonException {
    return MAPPER.writeValueAsString(value);
  }

  /** A stored text as a value of the type. */
  static <T> T decode(String text, Class<T> type) throws JacksonException {
    T value = MAPPER.readValue(text, type);
    if (value == null) {
      throw new IllegalArgumentException("the stored value is null");
    }
    return value;
  }

  /** A stored text as a tree, compact when written again (PostgreSQL writes a jsonb with spaces). */
  static JsonNode tree(String text) {
    return MAPPER.readTree(text);
  }

  /** A stored text without the spaces PostgreSQL writes a jsonb with. */
  static String compact(String text) {
    try {
      return MAPPER.writeValueAsString(MAPPER.readTree(text));
    } catch (JacksonException e) {
      return text; // not possible for a jsonb column's text
    }
  }
}
