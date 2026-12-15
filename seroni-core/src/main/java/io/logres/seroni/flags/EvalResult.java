package io.logres.seroni.flags;

/**
 * Typed output of evaluating one feature flag.
 *
 * @param value the resolved value
 * @param reason why this value was returned
 * @param ruleId the matched rule id, or empty string when no rule matched
 * @param <T> boolean or variant type
 */
public record EvalResult<T>(T value, EvalReason reason, String ruleId) {}
