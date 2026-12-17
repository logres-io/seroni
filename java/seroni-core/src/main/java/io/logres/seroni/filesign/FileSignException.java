package io.logres.seroni.filesign;

import org.jspecify.annotations.Nullable;

/** Thrown when file signing verification fails with a contract refusal reason. */
public final class FileSignException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  public static final String REASON_ENVELOPE_TOO_LARGE = "envelope_too_large";
  public static final String REASON_MALFORMED = "malformed";
  public static final String REASON_UNSUPPORTED_VERSION = "unsupported_version";
  public static final String REASON_UNSUPPORTED_ALG = "unsupported_alg";
  public static final String REASON_UNKNOWN_KEY = "unknown_key";
  public static final String REASON_KEY_ALG_MISMATCH = "key_alg_mismatch";
  public static final String REASON_INVALID_SIGNATURE = "invalid_signature";
  public static final String REASON_POLICY_NOT_MET = "policy_not_met";
  public static final String REASON_ISSUER_MISMATCH = "issuer_mismatch";
  public static final String REASON_CLIENT_MISMATCH = "client_mismatch";
  public static final String REASON_PURPOSE_MISMATCH = "purpose_mismatch";
  public static final String REASON_DIGEST_MISMATCH = "digest_mismatch";
  public static final String REASON_SIZE_MISMATCH = "size_mismatch";
  public static final String REASON_FILE_MISSING = "file_missing";
  public static final String REASON_UNEXPECTED_FILE = "unexpected_file";
  public static final String REASON_INVALID_PATH = "invalid_path";
  public static final String REASON_KEY_UNAVAILABLE = "key_unavailable";
  public static final String REASON_NO_TRUST_ANCHOR = "no_trust_anchor";
  public static final String REASON_UNTRUSTED_SIGNER = "untrusted_signer";
  public static final String REASON_CERT_EXPIRED = "cert_expired";
  public static final String REASON_MISSING_CONTENT = "missing_content";
  public static final String REASON_UNEXPECTED_CONTENT = "unexpected_content";
  public static final String REASON_SIGNER_NOT_FOUND = "signer_not_found";
  public static final String REASON_PIN_MISMATCH = "pin_mismatch";

  private final String reason;

  public FileSignException(String reason, String detail) {
    super("filesign: " + reason + ": " + detail);
    this.reason = reason;
  }

  public FileSignException(String reason, String detail, @Nullable Throwable cause) {
    super("filesign: " + reason + ": " + detail, cause);
    this.reason = reason;
  }

  public String reason() {
    return reason;
  }
}
