package io.logres.seroni.logging.logback;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.AppenderBase;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Trace;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.slf4j.LoggerFactory;
import org.slf4j.event.KeyValuePair;

/**
 * Logback appender that attaches {@code WARN} and {@code ERROR} log events to the active
 * FlowCatalyst trace span ({@link Trace#current()}) as {@code "log"} events.
 *
 * <p>To guarantee PII and secrets never leak into traces, only {@code log.severity}, the raw
 * uninterpolated message template ({@code log.message}), and the safe {@link ErrorLog} keys
 * ({@code error_code}, {@code error_type}, {@code error_kind}, {@code error_origin}) are attached —
 * never formatted arguments, arbitrary KVPs, or raw exception messages.
 */
public final class SpanLogEventAppender extends AppenderBase<ILoggingEvent> {

  private static final Set<String> SAFE_KEYS =
      Set.of(ErrorLog.CODE, ErrorLog.TYPE, ErrorLog.KIND, ErrorLog.ORIGIN);

  /** Creates the appender (usable from {@code logback.xml} or {@link #install()}). */
  public SpanLogEventAppender() {}

  /**
   * Installs and starts a {@link SpanLogEventAppender} on Logback's {@code ROOT} logger if not
   * already attached.
   */
  public static void install() {
    if (!(LoggerFactory.getILoggerFactory() instanceof LoggerContext ctx)) {
      return;
    }
    Logger root = ctx.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME);
    if (root.getAppender("FLOWCATALYST_SPAN_EVENTS") != null) {
      return;
    }
    SpanLogEventAppender appender = new SpanLogEventAppender();
    appender.setName("FLOWCATALYST_SPAN_EVENTS");
    appender.setContext(ctx);
    appender.start();
    root.addAppender(appender);
  }

  @Override
  protected void append(ILoggingEvent event) {
    Level level = event.getLevel();
    if (level == null || !level.isGreaterOrEqual(Level.WARN)) {
      return;
    }
    if (Trace.context().isEmpty()) {
      return;
    }
    List<Attr> attrs = new ArrayList<>(6);
    attrs.add(Attr.string("log.severity", level.toString()));
    String template = event.getMessage();
    if (template != null && !template.isEmpty()) {
      attrs.add(Attr.string("log.message", template));
    }
    List<KeyValuePair> kvps = event.getKeyValuePairs();
    if (kvps != null) {
      for (KeyValuePair kvp : kvps) {
        if (kvp != null
            && kvp.key != null
            && kvp.value != null
            && SAFE_KEYS.contains(kvp.key)) {
          String val = String.valueOf(kvp.value);
          if (!val.isEmpty()) {
            attrs.add(Attr.string(kvp.key, val));
          }
        }
      }
    }
    Trace.current().event("log", attrs.toArray(Attr[]::new));
  }
}
