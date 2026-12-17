package io.logres.seroni.usecase;

import io.logres.seroni.validate.FieldError;
import io.logres.seroni.validate.Validator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Readable static factories for {@link Check} and {@link LoadedCheck} return values, avoiding the
 * inverted {@code Optional.empty()} = allowed idiom.
 *
 * <pre>{@code
 * .authorizeLoaded((cx, cmd, ticket) ->
 *     ticket.requester().equals(cx.requirePrincipal().value())
 *         ? CheckResult.allow()
 *         : CheckResult.deny(UseCaseError.authorization("NOT_OWNER", "You can only comment on your own ticket.")))
 * }</pre>
 */
public final class CheckResult {

  private CheckResult() {}

  /**
   * Indicates that validation or authorization passed.
   *
   * @return {@link Optional#empty()}
   */
  public static Optional<UseCaseError> allow() {
    return Optional.empty();
  }

  /**
   * Refuses the command with {@code error}.
   *
   * @param error the use case error
   * @return {@code Optional.of(error)}
   */
  public static Optional<UseCaseError> deny(UseCaseError error) {
    return Optional.of(error);
  }

  /**
   * Validates {@code command} with a shared {@link Validator}, returning {@link #allow()} when
   * valid or a {@code VALIDATION} {@link UseCaseError} carrying field error details.
   *
   * @param <C> command type
   * @param validator the validator
   * @param command the command
   * @return allow or validation error
   */
  public static <C> Optional<UseCaseError> fromValidator(Validator<C> validator, C command) {
    List<FieldError> errors = validator.validate(command);
    if (errors.isEmpty()) {
      return allow();
    }
    Map<String, String> details = new LinkedHashMap<>();
    for (FieldError fe : errors) {
      details.merge(fe.field(), fe.message(), (a, b) -> a + "; " + b);
    }
    return deny(
        UseCaseError.validation("VALIDATION", "The command failed validation.")
            .withDetails(details));
  }
}
