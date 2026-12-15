package io.logres.seroni.objectstore.routes;

import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Method;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.ObjectStream;
import io.logres.seroni.objectstore.Part;
import io.logres.seroni.objectstore.SignedRequest;
import io.logres.seroni.objectstore.SignedUrlCheck;
import io.logres.seroni.objectstore.Upload;
import io.logres.seroni.objectstore.UploadResult;
import io.logres.seroni.objectstore.WriteOptions;
import java.io.IOException;
import java.io.InputStream;
import java.util.Objects;
import java.util.Optional;

/**
 * Linear helper mounting the signed URL routes ({@code GET}/{@code PUT
 * {object-stores.signed-urls.path}/{store}}) of the {@code memory} and {@code folder} object
 * stores.
 */
public final class ObjectRoutes {

  /** The module id. */
  public static final String ID = "object-store-routes";

  /** The code of a request that is not a URL this application signed. */
  public static final String CODE_INVALID = "SIGNED_URL_INVALID";

  /** The code of a URL this application signed that has expired. */
  public static final String CODE_EXPIRED = "SIGNED_URL_EXPIRED";

  private ObjectRoutes() {}

  /** Mounts the signed URL routes onto {@code routes}. */
  public static void mount(ObjectStores stores, Routes routes) {
    Routes own = routes.forModule(ID);
    String pattern = stores.signedPath() + "/{store}";
    own.get(pattern, request -> read(stores, request));
    own.put(
        pattern,
        request -> write(stores, request),
        RouteOptions.none().maxBodyBytes(Math.max(stores.maxSignedBody(), 1)));
  }

  private static SignedRequest verify(ObjectStores stores, Request request) {
    SignedUrlCheck check =
        stores.verifySignedRequest(
            request.method().name(), request.pathParam("store"), request.rawQuery());
    return switch (check) {
      case SignedUrlCheck.Allowed a -> a.request();
      case SignedUrlCheck.Expired e ->
          throw new HttpException(403, CODE_EXPIRED, "the signed URL has expired; ask for a new one");
      case SignedUrlCheck.Invalid i -> throw invalid();
    };
  }

  private static HttpException invalid() {
    return new HttpException(403, CODE_INVALID, "the URL is not a valid signed URL of this application");
  }

  private static Response read(ObjectStores stores, Request request) throws IOException {
    SignedRequest req = verify(stores, request);
    Optional<ObjectStream> found = ObjectStoreCapabilities.open(req.store(), req.key());
    if (found.isEmpty()) {
      throw new HttpException(404, "NOT_FOUND", "there is no value under this key");
    }
    ObjectStream stream = found.get();
    Response response;
    if (request.method() == Method.HEAD) {
      stream.close();
      response = Response.empty(200).header("Content-Type", stream.contentType());
    } else {
      response =
          Response.stream(
              200,
              stream.contentType(),
              out -> {
                try (InputStream in = stream.body()) {
                  in.transferTo(out);
                }
              });
    }
    response =
        response
            .header("Content-Length", Long.toString(stream.size()))
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", "sandbox; default-src 'none'")
            .header("Cache-Control", "private, no-store");
    if (!req.downloadName().isEmpty()) {
      response =
          response.header(
              "Content-Disposition", "attachment; filename=\"" + req.downloadName() + "\"");
    }
    return response;
  }

  private static Response write(ObjectStores stores, Request request) {
    SignedRequest req = verify(stores, request);
    if (!req.method().equals("PUT")) {
      throw invalid();
    }
    long length = request.contentLength();
    if (length < 0) {
      throw new HttpException(411, "LENGTH_REQUIRED", "a signed write needs a Content-Length");
    }
    if (length != req.size()) {
      throw validation(
          "the body must be exactly the " + req.size() + " bytes the URL was signed for");
    }
    try {
      if (req.isPart()) {
        Upload upload = Objects.requireNonNull(req.upload());
        UploadResult<Part> result =
            ObjectStoreCapabilities.writePart(
                req.store(), upload, req.part(), request.body(), req.size());
        return switch (result) {
          case UploadResult.Done<Part> d -> Response.empty(200).header("ETag", d.value().etag());
          case UploadResult.NotFound<Part> n ->
              throw new HttpException(404, "NOT_FOUND", "there is no such unfinished upload");
        };
      }
      String type = request.header("Content-Type");
      if (type == null || !type.strip().equals(req.contentType())) {
        throw validation(
            "the Content-Type must be exactly the one the URL was signed for: "
                + req.contentType());
      }
      ObjectStoreCapabilities.write(
          req.store(), req.key(), request.body(), WriteOptions.of(req.contentType(), req.size()));
      return Response.empty(200);
    } catch (IllegalArgumentException e) {
      throw validation("the body does not match what the URL was signed for");
    }
  }

  private static HttpException validation(String message) {
    return new HttpException(400, "VALIDATION_ERROR", message);
  }
}
