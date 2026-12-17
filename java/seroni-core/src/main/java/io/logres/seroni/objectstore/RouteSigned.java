package io.logres.seroni.objectstore;

/**
 * A store whose signed URLs are application routes: the memory and folder drivers. {@link
 * ObjectStoresModule} gives each the application's signer once, before the store is handed out.
 */
interface RouteSigned {

  void bindSigner(UrlSigner signer);

  long streamLimit();
}
