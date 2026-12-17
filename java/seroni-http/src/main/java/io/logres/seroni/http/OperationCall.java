package io.logres.seroni.http;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The request of one in-process call of a typed operation ({@link OperationCalls#call}).
 *
 * @param path the value of each path parameter, by name, not escaped
 * @param query the query parameters, by name, each with its values in order
 * @param body the JSON request body; empty for an operation without one
 * @param maxResponseBytes the largest response body kept; a larger one is dropped and the result
 *     says so ({@link OperationResult#tooLarge()}). Less than 1 keeps nothing
 */
@SuppressWarnings("ArrayRecordComponent")
public record OperationCall(
    Map<String, String> path, Map<String, List<String>> query, byte[] body, long maxResponseBytes) {

  /** Copies the maps; the body is not copied, so do not change it afterwards. */
  public OperationCall {
    path = Map.copyOf(path);
    Map<String, List<String>> copy = new LinkedHashMap<>();
    query.forEach((name, values) -> copy.put(name, List.copyOf(new ArrayList<>(values))));
    query = Collections.unmodifiableMap(copy);
  }
}
