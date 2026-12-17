package io.logres.seroni.trace;

/** Which side of a hop a span is. */
public enum Kind {
  /** Work inside the process. */
  INTERNAL,
  /** A request this process answers. */
  SERVER,
  /** A call this process makes: an outgoing request, a statement. */
  CLIENT,
  /** A message this process produces. */
  PRODUCER,
  /** A message this process handles: a dispatch, a scheduled job. */
  CONSUMER
}
