package io.logres.seroni.core;

import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Exporter;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.SpanId;
import io.logres.seroni.trace.Status;
import java.time.Duration;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.spi.LoggingEventBuilder;

/** Writes each span as one DEBUG line ({@code tracing.exporter: log}; local and test only). */
final class LogExporter implements Exporter {

  private static final Logger LOG = LoggerFactory.getLogger("io.logres.seroni.tracing");

  @Override
  public void export(List<SpanData> spans, Duration within) {
    for (SpanData s : spans) {
      LoggingEventBuilder line =
          LOG.atDebug()
              .addKeyValue("span", s.name())
              .addKeyValue("kind", s.kind().name())
              .addKeyValue("trace_id", s.traceId().toString())
              .addKeyValue("span_id", s.spanId().toString())
              .addKeyValue("took", Duration.between(s.start(), s.end()).toString());
      SpanId parent = s.parent();
      if (parent != null) {
        line = line.addKeyValue("parent_span_id", parent.toString());
      }
      if (s.status() == Status.ERROR) {
        line = line.addKeyValue("error", s.message());
      }
      for (Attr a : s.attrs()) {
        line =
            switch (a) {
              case Attr.Str v -> line.addKeyValue(v.key(), v.value());
              case Attr.Int v -> line.addKeyValue(v.key(), v.value());
              case Attr.Bool v -> line.addKeyValue(v.key(), v.value());
              case Attr.Dbl v -> line.addKeyValue(v.key(), v.value());
            };
      }
      line.log("span");
    }
  }
}
