package io.logres.seroni.httpclient;

/**
 * Told a breaker's state changes and refusals; the framework adapter records metrics, logs and the
 * health check from it. Called outside the breaker's lock, so an implementation may call {@link
 * Circuit#state()}. An exception it throws is logged and ignored.
 */
public interface CircuitObserver {

  /** Does nothing. */
  CircuitObserver NONE =
      new CircuitObserver() {
        @Override
        public void changed(CircuitChange change) {}

        @Override
        public void refused(String service) {}
      };

  /**
   * The breaker changed state.
   *
   * @param change what changed
   */
  void changed(CircuitChange change);

  /**
   * An attempt was refused by an open (or fully probed half-open) breaker. A refused attempt is not
   * an attempt: {@link ClientObserver} is not told.
   *
   * @param service the service's name
   */
  void refused(String service);
}
