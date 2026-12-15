package io.logres.seroni.trace;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

/**
 * An exporter that keeps what it is given, for tests of a whole application ({@code
 * AppOptions.builder().traceExporter(...)}). Spans arrive when the queue sends: at the latest when
 * the application closes. Published in the test-jar.
 */
public final class CollectingExporter implements Exporter {

  private final List<SpanData> spans = new ArrayList<>();
  private boolean shut;

  @Override
  public synchronized void export(List<SpanData> batch, Duration within) {
    spans.addAll(batch);
  }

  @Override
  public synchronized void shutdown() {
    shut = true;
  }

  /**
   * Everything exported so far.
   *
   * @return the spans in the order they were sent
   */
  public synchronized List<SpanData> spans() {
    return List.copyOf(spans);
  }

  /**
   * The names of everything exported so far.
   *
   * @return the names in the order the spans were sent
   */
  public synchronized List<String> names() {
    return spans.stream().map(SpanData::name).toList();
  }

  /**
   * Whether the queue shut the exporter down.
   *
   * @return true after the application closed
   */
  public synchronized boolean shut() {
    return shut;
  }
}
