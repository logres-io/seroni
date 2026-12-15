//! Signed HTTP routes serving the `memory` and `folder` object stores (object-stores contract
//! section 13).
//!
//! Mount either the standalone Axum router ([`router`]) or register the routes on a
//! [`seroni_http::Router`] ([`mount`]). The routes take no session and no bearer token: the HMAC
//! signature in the query string is the only credential. `s3` stores are never served here.

use std::io::{self, Cursor};
use std::sync::Arc;

use axum::Router as AxumRouter;
use axum::body::Body;
use axum::extract::{Path, Request as AxumRequest, State};
use axum::routing::get;
use futures::TryStreamExt;
use http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    ETAG, HeaderName, HeaderValue, X_CONTENT_TYPE_OPTIONS,
};
use http::{HeaderMap, Method, Response, StatusCode};
use seroni_http::{HttpError, Request as FwRequest, RouteOptions, Router as FwRouter};
use tokio::io::AsyncRead;
use tokio_util::io::{ReaderStream, StreamReader};

use crate::capabilities::{WriteStreamOptions, open_stream, write_part, write_stream};
use crate::signed_url::{SignedRequest, SignedUrlError};
use crate::store::ObjectStoreError;
use crate::stores::ObjectStores;

/// Error code returned (`403`) for a request that is not a valid signed URL of this application.
pub const CODE_INVALID: &str = "SIGNED_URL_INVALID";

/// Error code returned (`403`) for a signed URL whose expiry has passed.
pub const CODE_EXPIRED: &str = "SIGNED_URL_EXPIRED";

/// Error code returned (`411`) when a signed `PUT` omits `Content-Length`.
pub const CODE_LENGTH_REQUIRED: &str = "LENGTH_REQUIRED";

const NOSNIFF: &str = "nosniff";
const CSP_SANDBOX: &str = "sandbox; default-src 'none'";
const CACHE_NO_STORE: &str = "private, no-store";

/// Builds an [`axum::Router`] serving `GET`, `HEAD`, and `PUT` at `{signed_path}/{store}` for
/// every `memory` and `folder` store in `stores`.
pub fn router(stores: ObjectStores) -> AxumRouter {
    let pattern = format!("{}/{{store}}", stores.signed_path());
    AxumRouter::new()
        .route(&pattern, get(axum_read).put(axum_write))
        .with_state(stores)
}

/// Registers the signed `GET`, `HEAD`, and `PUT` routes on a [`seroni_http::Router`].
pub fn mount(router: &mut FwRouter, stores: ObjectStores) {
    let pattern = format!("{}/{{store}}", stores.signed_path());
    let max_body = usize::try_from(stores.max_signed_body().max(1)).unwrap_or(usize::MAX);

    let read_stores = stores.clone();
    let read_handler: seroni_http::HandlerFn = Arc::new(move |req: FwRequest| {
        let stores = read_stores.clone();
        Box::pin(async move { fw_read(&stores, req).await })
    });
    let head_stores = stores.clone();
    let head_handler: seroni_http::HandlerFn = Arc::new(move |req: FwRequest| {
        let stores = head_stores.clone();
        Box::pin(async move { fw_read(&stores, req).await })
    });
    let write_handler: seroni_http::HandlerFn = Arc::new(move |req: FwRequest| {
        let stores = stores.clone();
        Box::pin(async move { fw_write(&stores, req).await })
    });

    router.route(
        Method::GET,
        &pattern,
        read_handler,
        RouteOptions {
            registrant: "object-stores".to_owned(),
            ..RouteOptions::default()
        },
    );
    router.route(
        Method::HEAD,
        &pattern,
        head_handler,
        RouteOptions {
            registrant: "object-stores".to_owned(),
            ..RouteOptions::default()
        },
    );
    router.route(
        Method::PUT,
        &pattern,
        write_handler,
        RouteOptions {
            max_body_bytes: Some(max_body),
            registrant: "object-stores".to_owned(),
            ..RouteOptions::default()
        },
    );
}

fn verify(
    stores: &ObjectStores,
    method: &Method,
    store: &str,
    raw_query: &str,
) -> Result<SignedRequest, HttpError> {
    stores
        .verify_signed_request(method.as_str(), store, raw_query)
        .map_err(|err| match err {
            SignedUrlError::Expired { .. } => HttpError::forbidden(
                CODE_EXPIRED,
                "the signed URL has expired; ask for a new one",
            ),
            SignedUrlError::Invalid(_) => HttpError::forbidden(
                CODE_INVALID,
                "the URL is not a valid signed URL of this application",
            ),
        })
}

fn header_value(name: HeaderName, val: &str) -> Result<(HeaderName, HeaderValue), HttpError> {
    HeaderValue::from_str(val)
        .map(|hv| (name, hv))
        .map_err(|_| HttpError::internal())
}

async fn handle_read(
    stores: &ObjectStores,
    method: &Method,
    store: &str,
    raw_query: &str,
) -> Result<Response<Body>, HttpError> {
    let signed = verify(stores, method, store, raw_query)?;
    let maybe_stream = open_stream(signed.store.as_ref(), &signed.key)
        .await
        .map_err(|_| HttpError::internal())?;
    let Some(stream) = maybe_stream else {
        return Err(HttpError::not_found("there is no value under this key"));
    };

    let mut builder = Response::builder().status(StatusCode::OK);
    let (n, v) = header_value(CONTENT_TYPE, &stream.content_type)?;
    builder = builder.header(n, v);
    if let Some(size) = stream.size {
        let (n, v) = header_value(CONTENT_LENGTH, &size.to_string())?;
        builder = builder.header(n, v);
    }
    builder = builder
        .header(X_CONTENT_TYPE_OPTIONS, NOSNIFF)
        .header(CONTENT_SECURITY_POLICY, CSP_SANDBOX)
        .header(CACHE_CONTROL, CACHE_NO_STORE);

    if let Some(ref dl) = signed.download_as {
        let disp = format!("attachment; filename=\"{dl}\"");
        let (n, v) = header_value(CONTENT_DISPOSITION, &disp)?;
        builder = builder.header(n, v);
    }

    let body = if *method == Method::HEAD {
        drop(stream);
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::new(stream.body))
    };

    builder.body(body).map_err(|_| HttpError::internal())
}

fn check_put_headers(
    headers: &HeaderMap,
    signed: &SignedRequest,
    max_body: u64,
) -> Result<(), HttpError> {
    if signed.method != "PUT" {
        return Err(HttpError::forbidden(
            CODE_INVALID,
            "the URL is not a valid signed URL of this application",
        ));
    }
    let content_length = headers
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .ok_or_else(|| {
            HttpError::new(
                411,
                CODE_LENGTH_REQUIRED,
                "a signed write needs a Content-Length",
            )
        })?;
    if content_length > max_body {
        return Err(HttpError::payload_too_large(format!(
            "the body exceeds the maximum allowed size of {max_body} bytes"
        )));
    }
    if content_length != signed.size {
        return Err(HttpError::validation(format!(
            "the body must be exactly the {} bytes the URL was signed for",
            signed.size
        )));
    }
    if !signed.is_part {
        let got = headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .unwrap_or("");
        if got != signed.content_type {
            return Err(HttpError::validation(format!(
                "the Content-Type must be exactly the one the URL was signed for: {}",
                signed.content_type
            )));
        }
    }
    Ok(())
}

fn map_write_error(err: &ObjectStoreError) -> HttpError {
    match err {
        ObjectStoreError::UploadNotFound(_) => {
            HttpError::not_found("there is no such unfinished upload")
        }
        ObjectStoreError::Argument(_) => {
            HttpError::validation("the body does not match what the URL was signed for")
        }
        ObjectStoreError::Unsupported(_) | ObjectStoreError::Failed { .. } => HttpError::internal(),
    }
}

async fn finish_write<R>(signed: &SignedRequest, reader: R) -> Result<Response<Body>, HttpError>
where
    R: AsyncRead + Send,
{
    if signed.is_part {
        let Some(ref upload) = signed.upload else {
            return Err(HttpError::internal());
        };
        let Some(part_num) = signed.part else {
            return Err(HttpError::internal());
        };
        let part = write_part(signed.store.as_ref(), upload, part_num, reader, signed.size)
            .await
            .map_err(|e| map_write_error(&e))?;
        let (n, v) = header_value(ETAG, &part.etag)?;
        return Response::builder()
            .status(StatusCode::OK)
            .header(n, v)
            .body(Body::empty())
            .map_err(|_| HttpError::internal());
    }

    write_stream(
        signed.store.as_ref(),
        &signed.key,
        reader,
        WriteStreamOptions {
            content_type: signed.content_type.clone(),
            size: Some(signed.size),
        },
    )
    .await
    .map_err(|e| map_write_error(&e))?;

    Response::builder()
        .status(StatusCode::OK)
        .body(Body::empty())
        .map_err(|_| HttpError::internal())
}

async fn axum_read(
    State(stores): State<ObjectStores>,
    Path(store): Path<String>,
    request: AxumRequest,
) -> Response<Body> {
    let raw_query = request.uri().query().unwrap_or("");
    match handle_read(&stores, request.method(), &store, raw_query).await {
        Ok(resp) => resp,
        Err(err) => err.into_response(),
    }
}

async fn axum_write(
    State(stores): State<ObjectStores>,
    Path(store): Path<String>,
    request: AxumRequest,
) -> Response<Body> {
    let res: Result<Response<Body>, HttpError> = async {
        let raw_query = request.uri().query().unwrap_or("");
        let signed = verify(&stores, request.method(), &store, raw_query)?;
        let max_body = stores.max_signed_body().max(1);
        check_put_headers(request.headers(), &signed, max_body)?;
        let stream = request
            .into_body()
            .into_data_stream()
            .map_err(io::Error::other);
        let reader = StreamReader::new(stream);
        finish_write(&signed, reader).await
    }
    .await;

    match res {
        Ok(resp) => resp,
        Err(err) => err.into_response(),
    }
}

async fn fw_read(stores: &ObjectStores, req: FwRequest) -> Result<Response<Body>, HttpError> {
    let store = req.path_param("store").unwrap_or("");
    let raw_query = req.query.as_deref().unwrap_or("");
    handle_read(stores, &req.method, store, raw_query).await
}

async fn fw_write(stores: &ObjectStores, req: FwRequest) -> Result<Response<Body>, HttpError> {
    let store = req.path_param("store").unwrap_or("");
    let raw_query = req.query.as_deref().unwrap_or("");
    let signed = verify(stores, &req.method, store, raw_query)?;
    let max_body = stores.max_signed_body().max(1);
    check_put_headers(&req.headers, &signed, max_body)?;
    finish_write(&signed, Cursor::new(req.body)).await
}
