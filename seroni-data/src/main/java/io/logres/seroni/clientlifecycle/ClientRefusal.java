package io.logres.seroni.clientlifecycle;

import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Response;
import java.time.Duration;
import org.jspecify.annotations.Nullable;

/**
 * A request refused at the gate (contract section 8): the standard envelope, and {@code
 * Retry-After} for {@code CLIENT_NOT_READY}. The message names no reason: the reason is the
 * platform's and may be about the customer.
 */
public final class ClientRefusal extends HttpException {

  private static final long serialVersionUID = 1L;

  /** The client is being onboarded: {@code 503}, retry after five seconds. */
  public static final String NOT_READY = "CLIENT_NOT_READY";

  /** The client is held (suspended or offboarding): {@code 403}. */
  public static final String SUSPENDED = "CLIENT_SUSPENDED";

  /** The client is purging or purged: {@code 403}. */
  public static final String CLOSED = "CLIENT_CLOSED";

  /** The application does not serve the client: {@code 403}. */
  public static final String NOT_SERVED = "CLIENT_NOT_SERVED";

  /** The {@code Retry-After} of {@link #NOT_READY}. */
  public static final Duration NOT_READY_RETRY = Duration.ofSeconds(5);

  static ClientRefusal notReady() {
    return new ClientRefusal(503, NOT_READY, "This client is being set up. Try again shortly.", NOT_READY_RETRY);
  }

  static ClientRefusal suspended() {
    return new ClientRefusal(403, SUSPENDED, "This client is not available.", null);
  }

  static ClientRefusal closed() {
    return new ClientRefusal(403, CLOSED, "This client is closed.", null);
  }

  static ClientRefusal notServed() {
    return new ClientRefusal(403, NOT_SERVED, "This application does not serve this client.", null);
  }

  private final transient @Nullable Duration retryAfter;

  private ClientRefusal(int status, String code, String message, @Nullable Duration retryAfter) {
    super(status, code, message);
    this.retryAfter = retryAfter;
  }

  /**
   * The wait the answer asks for, or null.
   *
   * @return the {@code Retry-After}, or null
   */
  public @Nullable Duration retryAfter() {
    return retryAfter;
  }

  @Override
  public Response toResponse() {
    Response response = super.toResponse();
    Duration wait = retryAfter;
    return wait == null ? response : response.header("Retry-After", Long.toString(wait.toSeconds()));
  }
}
