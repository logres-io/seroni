package io.logres.seroni.httpclient;

/** Package-private seam between {@link ServiceClient}/{@link TokenCache} and a real or fake transport. */
interface Exchange extends AutoCloseable {

  Transport.Incoming exchange(Transport.Outgoing out) throws Transport.Failure, InterruptedException;

  @Override
  void close();
}
