package io.logres.seroni.longrun;

import io.logres.seroni.context.Context;
import io.logres.seroni.http.Handler;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreUnsupportedException;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.Page;
import io.logres.seroni.objectstore.ReadUrlOptions;
import io.logres.seroni.objectstore.SignedUrl;
import io.logres.seroni.objectstore.StoredObject;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * {@code GET {base}/long-runs/{id}/result}: a run's result object (contract section 11), under the
 * read rule: a redirect to a signed read URL when the module was built with {@link
 * LongRunModule.Builder#signedResults()} and the store can sign one, otherwise the bytes, which then
 * pass through this process whole.
 */
final class ResultRoute implements Handler {

  /** The answer for a result object that is no longer in its store. */
  static final String RESULT_GONE = "The result of this run is no longer kept.";

  private final LongRuns runs;

  ResultRoute(LongRuns runs) {
    this.runs = runs;
  }

  @Override
  public Response handle(Request request) throws Exception {
    Context cx = request.context();
    RunRow rec = runs.readable(cx, request.pathParam("id"));
    if (rec == null) {
      return HttpErrors.notFound(LongRuns.NO_SUCH_RUN);
    }
    String storeName = rec.objStore();
    String key = rec.objKey();
    if (rec.state() != State.SUCCEEDED || storeName == null || key == null) {
      return HttpErrors.notFound("This run has no result to download.");
    }
    ObjectStores stores = runs.stores();
    if (stores == null) {
      return HttpErrors.notFound("This run has no result to download.");
    }
    ObjectStore store;
    try {
      store = stores.get(storeName);
    } catch (IllegalArgumentException e) {
      throw new IllegalStateException(
          "longrun: the result of run " + rec.id() + " is in a store this application does not have: " + e.getMessage(), e);
    }
    if (runs.settings().signResults()) {
      Response redirect = redirectToResult(store, rec, key);
      if (redirect != null) {
        return redirect;
      }
    }
    Optional<StoredObject> object = store.read(key);
    if (object.isEmpty()) {
      return HttpErrors.notFound(RESULT_GONE);
    }
    String contentType = rec.objType();
    if (contentType == null || contentType.isEmpty()) {
      contentType = object.get().contentType();
    }
    String disposition = "attachment";
    String name = rec.objName();
    if (name != null && ResultObject.FILE_NAME.matcher(name).matches()) {
      disposition += "; filename=\"" + name + "\"";
    }
    return Response.bytes(200, contentType, object.get().content())
        .header("Content-Disposition", disposition)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, no-store");
  }

  /**
   * A {@code 303} to a signed read URL of the run's result object; null, having done nothing, when
   * the store cannot list or sign, so that the caller serves the bytes itself. It looks the key up
   * first: a signed URL of a value that is gone would send the reader to the store's own error. The
   * URL is a credential: it goes into the {@code Location} header and nowhere else.
   */
  private static @Nullable Response redirectToResult(ObjectStore store, RunRow rec, String key) {
    Page page;
    try {
      page = ObjectStoreCapabilities.list(store, io.logres.seroni.objectstore.ListOptions.under(key).withLimit(1));
    } catch (ObjectStoreUnsupportedException e) {
      return null;
    }
    if (page.entries().isEmpty() || !page.entries().get(0).key().equals(key)) {
      return HttpErrors.notFound(RESULT_GONE);
    }
    String name = rec.objName();
    if (name == null || !ResultObject.FILE_NAME.matcher(name).matches()) {
      name = "result";
    }
    try {
      ObjectStoreCapabilities.checkDownloadName(name);
    } catch (IllegalArgumentException e) {
      name = "result";
    }
    SignedUrl signed;
    try {
      signed =
          ObjectStoreCapabilities.readUrl(
              store, key, ReadUrlOptions.defaults().withExpiry(LongRuns.RESULT_LINK_EXPIRY).withDownloadName(name));
    } catch (ObjectStoreUnsupportedException e) {
      return null;
    }
    return Response.seeOther(signed.url())
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer");
  }
}
