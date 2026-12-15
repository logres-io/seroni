package io.logres.seroni.clientlifecycle;

/**
 * What one pass of the reconcile did.
 *
 * @param listed how many clients the platform listed
 * @param differences how many answers changed a row
 * @param failures how many failed transitions it recorded
 * @param purges how many purges it started
 * @param reports how many reports it repeated
 */
public record Reconciled(int listed, int differences, int failures, int purges, int reports) {

  /** Nothing done. */
  public static final Reconciled NONE = new Reconciled(0, 0, 0, 0, 0);
}
