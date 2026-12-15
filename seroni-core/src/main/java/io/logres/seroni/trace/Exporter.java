package io.logres.seroni.trace;

import java.time.Duration;
import java.util.List;

/**
 * Sends kept spans somewhere (tracing contract, section 8). The framework's own is {@link Otlp};
 * an application may pass another in code ({@code App.builder().traceExporter(...)}), which is how
 * an OpenTelemetry SDK exporter is used by anyone who wants one.
 */
public interface Exporter {

  /**
   * Sends one batch. A failure makes the queue try again, twice, and then drop the batch.
   *
   * @param spans the batch, at most 512 spans
   * @param within how long the send may take
   * @throws Exception when the batch could not be sent; the message must not repeat an address or
   *     a credential
   */
  void export(List<SpanData> spans, Duration within) throws Exception;

  /**
   * Releases what the exporter holds, after the last {@link #export}.
   *
   * @throws Exception any failure; it is logged
   */
  default void shutdown() throws Exception {}
}
