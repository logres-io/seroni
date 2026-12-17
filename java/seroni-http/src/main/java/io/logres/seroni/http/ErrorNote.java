package io.logres.seroni.http;

import io.logres.seroni.core.ErrorOrigin;
import io.logres.seroni.core.ServiceError;
import org.jspecify.annotations.Nullable;

/**
 * What an error envelope response says for the log about the error it answers (http contract,
 * section 5). It travels with the {@link Response} to the framework's middleware and is never
 * sent: not a header, not part of the body.
 *
 * @param code the envelope's {@code error} value, the access line's {@code error_code}
 * @param origin where the error was made, the access line's {@code error_origin}, or null
 * @param error the service error the response answers ({@link HttpErrors#of}), which the error
 *     mapping logs when it is a {@code 5xx} nobody logged; null for an envelope a handler built
 *     itself and for an exception, which the error mapping logs where it catches it
 */
record ErrorNote(String code, @Nullable ErrorOrigin origin, @Nullable ServiceError error) {

  /** The origin of an error made by the caller of this module's error factories. */
  static @Nullable ErrorOrigin callerOrigin() {
    return ErrorOrigin.outside(
        ErrorNote.class, HttpErrors.class, HttpException.class, Outcome.class, Outcome.SimpleError.class);
  }
}
