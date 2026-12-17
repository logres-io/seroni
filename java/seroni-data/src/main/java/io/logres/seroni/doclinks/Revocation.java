package io.logres.seroni.doclinks;

/**
 * The links a revocation reaches (contract section 7): one link by its id, or every link made
 * under a reference. Always the {@code Context}'s client's links only.
 */
public sealed interface Revocation permits Revocation.ById, Revocation.ByReference {

  /**
   * The link with this id, if it is the {@code Context}'s client's.
   *
   * @param id {@code dl_} and a TSID
   */
  record ById(String id) implements Revocation {}

  /**
   * Every link of the {@code Context}'s client made under this reference.
   *
   * @param reference the reference the links were made with
   */
  record ByReference(String reference) implements Revocation {}

  /**
   * The link with this id.
   *
   * @param id the link's id
   * @return the revocation
   */
  static Revocation byId(String id) {
    return new ById(id);
  }

  /**
   * Every link made under this reference.
   *
   * @param reference the reference
   * @return the revocation
   */
  static Revocation byReference(String reference) {
    return new ByReference(reference);
  }
}
