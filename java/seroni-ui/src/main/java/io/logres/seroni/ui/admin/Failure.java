package io.logres.seroni.ui.admin;

import java.util.Map;

/**
 * How an operation refused or failed, as a page shows it (contract section 3 rule 4).
 *
 * @param status the status the page answers a navigation with
 * @param code the envelope's code
 * @param message what the page shows: the operation's for a 4xx or a platform code, else the
 *     catalog's generic sentence
 * @param details the field errors, by field
 */
record Failure(int status, String code, String message, Map<String, String> details) {

  Failure {
    details = Map.copyOf(details);
  }
}
