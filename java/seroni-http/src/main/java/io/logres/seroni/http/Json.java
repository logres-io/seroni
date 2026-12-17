package io.logres.seroni.http;

import io.logres.seroni.validate.FieldError;
import io.logres.seroni.validate.ValidationException;

import com.fasterxml.jackson.annotation.JsonFormat;
import com.fasterxml.jackson.annotation.JsonInclude;
import io.logres.seroni.measure.MeasureException;
import java.math.BigDecimal;
import java.util.List;
import tools.jackson.core.JacksonException;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.core.exc.StreamReadException;
import tools.jackson.core.exc.UnexpectedEndOfInputException;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.cfg.CoercionAction;
import tools.jackson.databind.cfg.CoercionInputShape;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.cfg.DateTimeFeature;
import tools.jackson.databind.exc.InvalidNullException;
import tools.jackson.databind.exc.MismatchedInputException;
import tools.jackson.databind.exc.UnrecognizedPropertyException;
import tools.jackson.databind.json.JsonMapper;

/**
 * The HTTP module's Jackson 3 mapper: unknown properties fail, null for a primitive fails,
 * trailing content fails, duplicate keys fail, dates are ISO-8601, no default typing.
 */
public final class Json {

  private static final ObjectMapper MAPPER = strict().build();

  /**
   * The typed-operation mapper (OpenAPI contract sections 3 and 5.1): the same strictness, plus
   * null record components omitted ({@code NON_NULL}), {@code BigDecimal} written as a JSON string
   * (and read from a string or a number), durations as ISO-8601, and the context id types ({@code
   * ClientId}, {@code PrincipalId}, {@code ApplicationCode}, {@code CorrelationId}) as plain
   * strings, and the measure types ({@code Money}, {@code Quantity}, {@code UnitPrice}, {@code
   * Currency}, {@code Unit}) as the measure contract's wire forms.
   */
  private static final ObjectMapper OPERATIONS =
      strict()
          .disable(DateTimeFeature.WRITE_DURATIONS_AS_TIMESTAMPS)
          .changeDefaultPropertyInclusion(i -> i.withValueInclusion(JsonInclude.Include.NON_NULL))
          .withConfigOverride(
              BigDecimal.class, o -> o.setFormat(JsonFormat.Value.forShape(JsonFormat.Shape.STRING)))
          .addModule(ContextIdsModule.create())
          .addModule(MeasureModule.create())
          .build();

  private Json() {}

  private static JsonMapper.Builder strict() {
    return JsonMapper.builder()
        .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
        .enable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
        .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
        // A number or a boolean where a text is expected is a wrong type (http contract section 7),
        // not a text: Jackson would otherwise read 5 as "5".
        .withCoercionConfig(
            String.class,
            c -> {
              c.setCoercion(CoercionInputShape.Integer, CoercionAction.Fail);
              c.setCoercion(CoercionInputShape.Float, CoercionAction.Fail);
              c.setCoercion(CoercionInputShape.Boolean, CoercionAction.Fail);
            })
        .disable(DateTimeFeature.WRITE_DATES_AS_TIMESTAMPS);
  }

  /**
   * The shared mapper. Thread-safe; do not reconfigure.
   *
   * @return the mapper
   */
  public static ObjectMapper mapper() {
    return MAPPER;
  }

  /**
   * The mapper typed operations read bodies and write responses with. Plain routes and {@link
   * Response#json} use {@link #mapper()}, which keeps writing {@code null}s (owner ruling
   * 2026-10-14). Thread-safe; do not reconfigure.
   *
   * @return the mapper
   */
  public static ObjectMapper operationMapper() {
    return OPERATIONS;
  }

  /**
   * Turns a decode failure into a {@link ValidationException} with one {@code INVALID_JSON}
   * error. The message never echoes the offending value.
   *
   * @param e the decode failure
   * @return the exception to throw
   */
  static ValidationException toValidation(JacksonException e) {
    if (e.getCause() instanceof MeasureException m) {
      return new ValidationException(List.of(new FieldError(pathOf(e), m.code(), String.valueOf(m.getMessage()))));
    }
    String message;
    if (e instanceof UnrecognizedPropertyException) {
      message = "unknown property";
    } else if (e instanceof InvalidNullException) {
      message = "must not be null";
    } else if (e instanceof UnexpectedEndOfInputException) {
      message = "unexpected end of input";
    } else if (e instanceof StreamReadException) {
      message = "malformed JSON";
    } else if (e instanceof MismatchedInputException) {
      message = "wrong type or format";
    } else {
      message = "invalid JSON";
    }
    return new ValidationException(List.of(new FieldError(pathOf(e), "INVALID_JSON", message)));
  }

  private static String pathOf(JacksonException e) {
    StringBuilder sb = new StringBuilder();
    appendReferences(sb, e.getPath());
    if (sb.isEmpty() && e instanceof StreamReadException sre && sre.processor() != null) {
      // The tokenizer failed (the text is cut off, or not JSON): the databind path is empty, so
      // name the member the parser was reading, which is the key of the detail (ruling 2026-12-17).
      java.util.ArrayDeque<String> names = new java.util.ArrayDeque<>();
      for (tools.jackson.core.TokenStreamContext ctx = sre.processor().streamReadContext();
          ctx != null;
          ctx = ctx.getParent()) {
        if (ctx.inObject() && ctx.currentName() != null) {
          names.addFirst(ctx.currentName());
        } else if (ctx.inArray() && ctx.getCurrentIndex() >= 0) {
          names.addFirst("[" + ctx.getCurrentIndex() + "]");
        }
      }
      for (String n : names) {
        if (!sb.isEmpty() && !n.startsWith("[")) {
          sb.append('.');
        }
        sb.append(n);
      }
    }
    return sb.isEmpty() ? "body" : sb.toString();
  }

  private static void appendReferences(StringBuilder sb, List<JacksonException.Reference> refs) {
    for (JacksonException.Reference ref : refs) {
      String name = ref.getPropertyName();
      if (name != null) {
        if (!sb.isEmpty()) {
          sb.append('.');
        }
        sb.append(name);
      } else if (ref.getIndex() >= 0) {
        sb.append('[').append(ref.getIndex()).append(']');
      }
    }
  }
}
