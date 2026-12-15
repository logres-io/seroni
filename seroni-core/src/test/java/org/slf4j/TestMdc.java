package org.slf4j;

import org.slf4j.helpers.BasicMDCAdapter;

/**
 * Gives the tests an {@code MDC} that holds what is put in it. The test backend (slf4j-simple) has
 * none: its adapter drops every value, so what the framework writes for log lines could not be
 * seen. The class sits in SLF4J's package because the method that sets the adapter is visible only
 * there; it changes nothing but the adapter, and only in the test JVM. Published in the test-jar
 * for the modules that test what is on their log lines.
 */
public final class TestMdc {

  private TestMdc() {}

  /** Installs an adapter that keeps values per thread. Safe to call more than once. */
  public static synchronized void install() {
    LoggerFactory.getILoggerFactory(); // the backend sets its own adapter when it is first bound
    if (!(MDC.getMDCAdapter() instanceof BasicMDCAdapter)) {
      MDC.setMDCAdapter(new BasicMDCAdapter());
    }
  }
}
