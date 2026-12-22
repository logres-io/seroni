package io.logres.seroni.workflow;

import io.logres.seroni.usecase.RefusedWriteException;
import io.logres.seroni.usecase.UseCaseError;
import java.nio.charset.StandardCharsets;

/** Writes the payloads of runs and signals. */
final class Payloads {

  private Payloads() {}

  /**
   * Writes {@code value} as JSON.
   *
   * @param label what it is, for the refusal
   * @throws RefusedWriteException when it is longer than {@code maxBytes}
   */
  static String encode(Object value, String label, int maxBytes) {
    String json = WorkflowJson.MAPPER.writeValueAsString(value);
    if (json.getBytes(StandardCharsets.UTF_8).length > maxBytes) {
      throw new RefusedWriteException(
          UseCaseError.validation(
              Workflows.CODE_PAYLOAD_TOO_LARGE,
              "The " + label + " exceeds the maximum allowed size."));
    }
    return json;
  }
}
