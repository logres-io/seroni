package io.logres.seroni.flags;

/** Explains which step of the deterministic evaluation order produced an {@link EvalResult}. */
public enum EvalReason {
  CODE_DEFAULT,
  KILLED,
  CLIENT_RULE,
  CLIENT_OVERRIDE,
  GLOBAL_RULE,
  GLOBAL_DEFAULT,
  FALLBACK_ERROR
}
