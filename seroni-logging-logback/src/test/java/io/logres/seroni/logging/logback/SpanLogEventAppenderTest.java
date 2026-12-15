package io.logres.seroni.logging.logback;

import static org.assertj.core.api.Assertions.assertThat;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Event;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Tracer;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class SpanLogEventAppenderTest {

  @Test
  void attachesSafeWarnAndErrorEventsWithoutInterpolatedPii() {
    LoggerContext ctx = new LoggerContext();
    SpanLogEventAppender appender = new SpanLogEventAppender();
    appender.setContext(ctx);
    appender.start();
    Logger log = ctx.getLogger("test.span.logs");
    log.setLevel(Level.DEBUG);
    log.addAppender(appender);

    List<SpanData> exported = new ArrayList<>();
    Tracer tracer =
        Tracer.builder(InstantSource.system())
            .ratio(1.0)
            .sink(exported::addAll)
            .build();

    Span root = tracer.root(Kind.SERVER, "GET /orders", Origin.none());
    root.run(
        () -> {
          log.info("ignored info {}", "secret");
          log.atWarn()
              .addKeyValue(ErrorLog.CODE, "UPSTREAM_BUSY")
              .addKeyValue("email", "ada@example.com")
              .log("retrying call for {}", "ada@example.com");
          log.atError()
              .addKeyValue(ErrorLog.TYPE, "java.io.IOException")
              .addKeyValue("secret_hint", "hunter2")
              .log("processing failed");
        });
    root.end();

    assertThat(exported).hasSize(1);
    List<Event> events = exported.getFirst().events();
    assertThat(events).hasSize(2);
    assertThat(events.get(0).name()).isEqualTo("log");
    assertThat(events.get(0).attrs())
        .contains(
            Attr.string("log.severity", "WARN"),
            Attr.string("log.message", "retrying call for {}"),
            Attr.string(ErrorLog.CODE, "UPSTREAM_BUSY"))
        .noneMatch(a -> a.key().equals("email") || a.toString().contains("ada@example.com"));
    assertThat(events.get(1).attrs())
        .contains(
            Attr.string("log.severity", "ERROR"),
            Attr.string("log.message", "processing failed"),
            Attr.string(ErrorLog.TYPE, "java.io.IOException"))
        .noneMatch(a -> a.key().equals("secret_hint") || a.toString().contains("hunter2"));
  }
}
