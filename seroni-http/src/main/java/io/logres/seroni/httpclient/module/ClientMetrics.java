package io.logres.seroni.httpclient.module;

import io.logres.seroni.httpclient.CircuitChange;
import io.logres.seroni.httpclient.CircuitObserver;
import io.logres.seroni.httpclient.ClientObserver;
import io.logres.seroni.httpclient.HttpClientException;
import io.logres.seroni.httpclient.RequestMethod;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Gauge;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import java.util.Locale;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Records every attempt as {@code fw_http_client_requests_total} and its duration timer, and each
 * client's circuit breaker as {@code fw_http_client_circuit_state}, {@code
 * fw_http_client_circuit_opened_total} and {@code fw_http_client_circuit_rejected_total}. A refused
 * attempt is not an attempt: it is counted only as rejected.
 */
final class ClientMetrics implements ClientObserver, CircuitObserver {

  private static final Logger LOG = LoggerFactory.getLogger(ClientMetrics.class);

  /** The breaker's state as the gauge reports it. */
  static double stateValue(io.logres.seroni.httpclient.CircuitState state) {
    return switch (state) {
      case CLOSED -> 0;
      case OPEN -> 1;
      case HALF_OPEN -> 2;
    };
  }

  private final Counter requests;
  private final Timer durations;
  private final Gauge circuitState;
  private final Counter circuitOpened;
  private final Counter circuitRejected;

  ClientMetrics(Metrics metrics) {
    this.requests =
        metrics.counter(
            "fw_http_client_requests_total",
            "Outgoing HTTP attempts by service, method and outcome (status, or failure kind).",
            "service",
            "method",
            "outcome");
    this.durations =
        metrics.timer(
            "fw_http_client_request_duration_seconds",
            "Outgoing HTTP attempt duration by service and method.",
            "service",
            "method");
    this.circuitState =
        metrics.gauge(
            "fw_http_client_circuit_state",
            "Circuit breaker state by service: 0 closed, 1 open, 2 half-open.",
            "service");
    this.circuitOpened =
        metrics.counter(
            "fw_http_client_circuit_opened_total", "Transitions of a service's circuit breaker to open.", "service");
    this.circuitRejected =
        metrics.counter(
            "fw_http_client_circuit_rejected_total", "Attempts refused by a service's circuit breaker.", "service");
  }

  /** Creates a breaker's series at 0, so they exist before the first change. */
  void track(String service) {
    circuitState.labels(service).set(0);
    circuitOpened.labels(service).inc(0);
    circuitRejected.labels(service).inc(0);
  }

  @Override
  public void changed(CircuitChange change) {
    circuitState.labels(change.service()).set(stateValue(change.to()));
    switch (change.to()) {
      case OPEN -> {
        circuitOpened.labels(change.service()).inc();
        LOG.warn(
            "circuit opened: service={} window attempts={} failures={} open for {}",
            change.service(),
            change.attempts(),
            change.failures(),
            change.openFor());
      }
      case CLOSED -> LOG.info("circuit closed: service={} reset={}", change.service(), change.reset());
      case HALF_OPEN -> LOG.debug("circuit half-open: service={}", change.service());
    }
  }

  @Override
  public void refused(String service) {
    circuitRejected.labels(service).inc();
  }

  @Override
  public void attempted(
      String service,
      RequestMethod method,
      String pathTemplate,
      int status,
      HttpClientException.@Nullable Kind failure,
      long nanos,
      int attempt) {
    String outcome = failure == null ? Integer.toString(status) : failure.name().toLowerCase(Locale.ROOT);
    requests.labels(service, method.name(), outcome).inc();
    durations.labels(service, method.name()).recordNanos(nanos);
  }

  /**
   * An observer for one client that can be retired: after {@link Scoped#close()} its attempts are
   * dropped and the client's series are removed, so a removed client leaves no meters behind.
   */
  Scoped scoped() {
    return new Scoped();
  }

  /** Records for one registered client until closed. */
  final class Scoped implements ClientObserver, CircuitObserver {
    private boolean closed;

    @Override
    public synchronized void attempted(
        String service,
        RequestMethod method,
        String pathTemplate,
        int status,
        HttpClientException.@Nullable Kind failure,
        long nanos,
        int attempt) {
      if (!closed) {
        ClientMetrics.this.attempted(service, method, pathTemplate, status, failure, nanos, attempt);
      }
    }

    @Override
    public synchronized void changed(CircuitChange change) {
      if (!closed) {
        ClientMetrics.this.changed(change);
      }
    }

    @Override
    public synchronized void refused(String service) {
      if (!closed) {
        ClientMetrics.this.refused(service);
      }
    }

    /** Stops recording and removes the service's series; later attempts in flight are not recorded. */
    synchronized void close(String service) {
      if (!closed) {
        closed = true;
        requests.removeSeries("service", service);
        durations.removeSeries("service", service);
        circuitState.removeSeries("service", service);
        circuitOpened.removeSeries("service", service);
        circuitRejected.removeSeries("service", service);
      }
    }
  }
}
