//! Opt-in response compression (server-rendered UI contract, section 12).
//!
//! [`middleware`] is a global [`Middleware`](crate::router::Middleware), off until the application
//! adds it (`router.use_middleware(compress::middleware())`). It picks brotli or gzip from
//! `Accept-Encoding` ([`negotiate`]), compresses `text/html`, `text/event-stream`, `text/css`,
//! `text/javascript` and `image/svg+xml` answers, never one that already has a `Content-Encoding`,
//! adds `Vary: Accept-Encoding` to every answer of those types (compressed or not), and encodes a
//! body frame by frame: the encoder is flushed after every frame, so each server-sent event reaches
//! the browser as it is sent. The stream ends with the gzip trailer or the final brotli block.
//!
//! An `ETag` validates one representation, and a compressed body is another one: a compressed
//! answer's tag gets the coding as a suffix inside the quotes (`"abc"` becomes `"abc-br"` or
//! `"abc-gz"`, a weak tag keeps its `W/`; [`variant_tag`]). An `If-None-Match` entry that carries
//! the suffix of the coding this request negotiated is read as the handler's own tag, so the
//! handler's conditional-request logic (the assets' `304`) works unchanged, and each variant matches
//! only its own tag. An entry of the other coding matches nothing; an entry with no suffix still
//! reaches the handler as sent, so it matches the uncompressed tag.
//!
//! For content compressed ahead of time (the assets handler of `seroni-ui`) there are [`encode`],
//! [`negotiate`], [`compressible`], [`add_vary`] and [`variant_tag`]. An answer that already has a
//! `Content-Encoding` passes through [`middleware`] as it is.

use std::io::{self, Write};
use std::mem::take;
use std::sync::{Arc, Mutex, PoisonError};

use axum::body::Body;
use brotli::CompressorWriter;
use bytes::Bytes;
use flate2::Compression;
use flate2::write::GzEncoder;
use futures::stream::unfold;
use http::header::{ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, ETAG};
use http::header::{HeaderMap, HeaderValue, IF_NONE_MATCH, VARY};
use http::{Method, Response, StatusCode};
use http_body_util::BodyExt as _;

use crate::router::{Middleware, Next, Request};

/// Brotli quality for answers compressed while they are sent (the level Go uses: 5 is close to 6 in
/// size and a good deal faster than 9 on a stream).
const STREAM_BROTLI_QUALITY: u32 = 5;
/// Brotli quality for content compressed once and kept ([`encode`]); 11 takes seconds on a large
/// script, too long for the request that pays for it.
const KEPT_BROTLI_QUALITY: u32 = 9;
/// Brotli window (log2 of bytes), the library default.
const BROTLI_WINDOW: u32 = 22;
/// Brotli's internal output buffer.
const BROTLI_BUFFER: usize = 4096;
/// gzip level of kept content.
const KEPT_GZIP_LEVEL: u32 = 9;

/// A content coding this module can produce.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Coding {
    /// Brotli, `Content-Encoding: br`, `ETag` suffix `-br`.
    Brotli,
    /// gzip, `Content-Encoding: gzip`, `ETag` suffix `-gz`.
    Gzip,
}

impl Coding {
    /// The coding's name in `Accept-Encoding` and `Content-Encoding`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Brotli => "br",
            Self::Gzip => "gzip",
        }
    }

    /// The suffix a compressed answer's `ETag` gets inside the quotes.
    #[must_use]
    pub const fn etag_suffix(self) -> &'static str {
        match self {
            Self::Brotli => "-br",
            Self::Gzip => "-gz",
        }
    }
}

/// Picks the coding for a request's `Accept-Encoding`: brotli or gzip, whichever has the higher
/// q-value (brotli on a tie), `None` for neither. `q=0` refuses a coding, and `*` stands for any
/// coding not listed by name (RFC 9110, 12.5.3).
#[must_use]
pub fn negotiate(accept_encoding: &str) -> Option<Coding> {
    let (mut q_br, mut q_gz, mut q_any) = (-1.0_f64, -1.0_f64, -1.0_f64);
    for part in accept_encoding.split(',') {
        let (name, params) = part.trim().split_once(';').unwrap_or((part.trim(), ""));
        let name = name.trim().to_ascii_lowercase();
        let mut q = 1.0_f64;
        if let Some((k, v)) = params.trim().split_once('=')
            && k.trim().eq_ignore_ascii_case("q")
        {
            match v.trim().parse::<f64>() {
                Ok(f) => q = f,
                Err(_) => continue,
            }
        }
        match name.as_str() {
            "br" => q_br = q,
            "gzip" | "x-gzip" => q_gz = q,
            "*" => q_any = q,
            _ => {}
        }
    }
    if q_br < 0.0 {
        q_br = q_any;
    }
    if q_gz < 0.0 {
        q_gz = q_any;
    }
    if q_br > 0.0 && q_br >= q_gz {
        Some(Coding::Brotli)
    } else if q_gz > 0.0 {
        Some(Coding::Gzip)
    } else {
        None
    }
}

/// The media types [`middleware`] compresses.
fn streamed(media_type: &str) -> bool {
    matches!(
        media_type,
        "text/html" | "text/event-stream" | "text/css" | "text/javascript" | "image/svg+xml"
    )
}

/// Reports whether a static file of this `Content-Type` is compressed ahead of time (contract
/// section 12): `text/css`, `text/javascript` and `image/svg+xml`.
#[must_use]
pub fn compressible(content_type: &str) -> bool {
    matches!(
        media_type(content_type).as_str(),
        "text/css" | "text/javascript" | "image/svg+xml"
    )
}

fn media_type(content_type: &str) -> String {
    content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

/// Adds `Accept-Encoding` to the `Vary` header, once.
pub fn add_vary(headers: &mut HeaderMap) {
    let present = headers.get_all(VARY).iter().any(|v| {
        v.to_str().is_ok_and(|s| {
            s.split(',')
                .map(str::trim)
                .any(|f| f == "*" || f.eq_ignore_ascii_case("accept-encoding"))
        })
    });
    if !present {
        headers.append(VARY, HeaderValue::from_static("Accept-Encoding"));
    }
}

/// The `ETag` of `etag`'s representation compressed with `coding`: the coding's suffix inside the
/// quotes (`"abc"` becomes `"abc-br"` or `"abc-gz"`, `W/` kept). Anything that is not a quoted
/// entity-tag is returned as it is.
#[must_use]
pub fn variant_tag(etag: &str, coding: Coding) -> String {
    add_suffix(etag, coding.etag_suffix())
}

fn add_suffix(etag: &str, suffix: &str) -> String {
    if let Some(tag) = etag.strip_suffix('"')
        && (tag.starts_with('"') || tag.starts_with("W/\""))
        && tag.len() > 1
    {
        return format!("{tag}{suffix}\"");
    }
    etag.to_owned()
}

/// A write target the encoder fills and the body stream drains.
#[derive(Clone, Default)]
struct Sink(Arc<Mutex<Vec<u8>>>);

impl Sink {
    fn take(&self) -> Vec<u8> {
        take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// A streaming encoder over a [`Sink`].
enum Encoder {
    Gzip(GzEncoder<Sink>),
    Brotli(Box<CompressorWriter<Sink>>),
}

impl Encoder {
    fn new(coding: Coding, sink: Sink) -> Self {
        match coding {
            Coding::Gzip => Self::Gzip(GzEncoder::new(sink, Compression::default())),
            Coding::Brotli => Self::Brotli(Box::new(CompressorWriter::new(
                sink,
                BROTLI_BUFFER,
                STREAM_BROTLI_QUALITY,
                BROTLI_WINDOW,
            ))),
        }
    }

    /// Writes `data` and flushes the encoder, so everything written so far can be sent.
    fn write_flush(&mut self, data: &[u8]) -> io::Result<()> {
        match self {
            Self::Gzip(w) => {
                w.write_all(data)?;
                w.flush()
            }
            Self::Brotli(w) => {
                w.write_all(data)?;
                w.flush()
            }
        }
    }

    /// Ends the compressed stream: the gzip trailer, the final brotli block.
    fn finish(self) -> io::Result<()> {
        match self {
            Self::Gzip(w) => w.finish().map(|_| ()),
            Self::Brotli(w) => {
                drop(w.into_inner());
                Ok(())
            }
        }
    }
}

/// Compresses `body` once with `coding` (brotli 9, gzip 9), for content compressed once and kept,
/// like the static assets. `None` if the encoder fails (it does not, writing to memory).
#[must_use]
pub fn encode(coding: Coding, body: &[u8]) -> Option<Vec<u8>> {
    match coding {
        Coding::Brotli => {
            let mut w = CompressorWriter::new(
                Vec::new(),
                BROTLI_BUFFER,
                KEPT_BROTLI_QUALITY,
                BROTLI_WINDOW,
            );
            w.write_all(body).ok()?;
            Some(w.into_inner())
        }
        Coding::Gzip => {
            let mut w = GzEncoder::new(Vec::new(), Compression::new(KEPT_GZIP_LEVEL));
            w.write_all(body).ok()?;
            w.finish().ok()
        }
    }
}

/// The compression middleware (see the module comment). Off until added to the router.
#[must_use]
pub fn middleware() -> Middleware {
    Arc::new(|mut req: Request, next: Next| {
        Box::pin(async move {
            let coding = req
                .headers
                .get(ACCEPT_ENCODING)
                .and_then(|v| v.to_str().ok())
                .and_then(negotiate);
            let head = req.method == Method::HEAD;
            let mut matched_variant = false;
            if let Some(c) = coding {
                matched_variant = strip_variant_tags(&mut req.headers, c.etag_suffix());
            }
            let resp = next(req).await?;
            Ok(decide(resp, coding, head, matched_variant))
        })
    })
}

/// Removes the suffix from every entity-tag of the `If-None-Match` values that carries it, and
/// reports whether one did.
fn strip_variant_tags(headers: &mut HeaderMap, suffix: &str) -> bool {
    if !headers.contains_key(IF_NONE_MATCH) {
        return false;
    }
    let mut stripped = false;
    let values: Vec<HeaderValue> = headers
        .get_all(IF_NONE_MATCH)
        .iter()
        .map(|v| {
            let Ok(s) = v.to_str() else {
                return v.clone();
            };
            let parts: Vec<String> = s
                .split(',')
                .map(|part| {
                    let t = part.trim();
                    if let Some(tag) = t.strip_suffix(&format!("{suffix}\""))
                        && (tag.starts_with('"') || tag.starts_with("W/\""))
                    {
                        stripped = true;
                        format!("{tag}\"")
                    } else {
                        part.to_owned()
                    }
                })
                .collect();
            HeaderValue::from_str(&parts.join(",")).unwrap_or_else(|_| v.clone())
        })
        .collect();
    if stripped {
        headers.remove(IF_NONE_MATCH);
        for v in values {
            headers.append(IF_NONE_MATCH, v);
        }
    }
    stripped
}

/// Decides, once the answer is known, whether and how it is compressed.
fn decide(
    resp: Response<Body>,
    coding: Option<Coding>,
    head: bool,
    matched_variant: bool,
) -> Response<Body> {
    let (mut parts, body) = resp.into_parts();
    if parts.status == StatusCode::NOT_MODIFIED && matched_variant {
        let tag = parts
            .headers
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        if let (Some(tag), Some(c)) = (tag, coding) {
            // The 304 of a conditional request that named the compressed variant (it has no
            // Content-Type to look at): the same tag the 200 carries.
            if let Ok(v) = HeaderValue::from_str(&variant_tag(&tag, c)) {
                parts.headers.insert(ETAG, v);
            }
            add_vary(&mut parts.headers);
            return Response::from_parts(parts, body);
        }
    }
    let ctype = parts
        .headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(media_type)
        .unwrap_or_default();
    if !streamed(&ctype) || parts.headers.contains_key(CONTENT_ENCODING) {
        return Response::from_parts(parts, body);
    }
    add_vary(&mut parts.headers);
    let Some(coding) = coding else {
        return Response::from_parts(parts, body);
    };
    if parts.status == StatusCode::NO_CONTENT || parts.status == StatusCode::NOT_MODIFIED {
        return Response::from_parts(parts, body);
    }
    let tag = parts
        .headers
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|t| variant_tag(t, coding));
    if let Some(v) = tag.and_then(|t| HeaderValue::from_str(&t).ok()) {
        parts.headers.insert(ETAG, v);
    }
    parts
        .headers
        .insert(CONTENT_ENCODING, HeaderValue::from_static(coding.as_str()));
    parts.headers.remove(CONTENT_LENGTH);
    // A HEAD answer carries the headers of the GET answer and no body.
    let body = if head {
        Body::empty()
    } else {
        encoded_body(body, coding)
    };
    Response::from_parts(parts, body)
}

/// The state of the encoding stream.
struct Encoding {
    inner: Body,
    encoder: Option<Encoder>,
    sink: Sink,
}

/// Wraps `inner` so every data frame is encoded and flushed as it arrives, and the stream is closed
/// when the body ends.
fn encoded_body(inner: Body, coding: Coding) -> Body {
    let sink = Sink::default();
    let state = Encoding {
        inner,
        encoder: Some(Encoder::new(coding, sink.clone())),
        sink,
    };
    Body::from_stream(unfold(state, |mut st| async move {
        loop {
            let enc = st.encoder.as_mut()?;
            match st.inner.frame().await {
                Some(Ok(frame)) => {
                    // Trailers have no place in a compressed stream of these types.
                    let Ok(data) = frame.into_data() else {
                        continue;
                    };
                    if data.is_empty() {
                        continue;
                    }
                    if let Err(e) = enc.write_flush(&data) {
                        st.encoder = None;
                        return Some((Err(e), st));
                    }
                    let out = st.sink.take();
                    if out.is_empty() {
                        continue;
                    }
                    return Some((Ok(Bytes::from(out)), st));
                }
                Some(Err(e)) => {
                    st.encoder = None;
                    return Some((Err(io::Error::other(e)), st));
                }
                None => {
                    let enc = st.encoder.take()?;
                    if let Err(e) = enc.finish() {
                        return Some((Err(e), st));
                    }
                    let out = st.sink.take();
                    if out.is_empty() {
                        return None;
                    }
                    return Some((Ok(Bytes::from(out)), st));
                }
            }
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiate_picks_by_q_value() {
        for (input, want) in [
            ("", None),
            ("identity", None),
            ("gzip", Some(Coding::Gzip)),
            ("x-gzip", Some(Coding::Gzip)),
            ("gzip, deflate, br, zstd", Some(Coding::Brotli)),
            ("br;q=0, gzip", Some(Coding::Gzip)),
            ("gzip;q=0", None),
            ("br;q=0.5, gzip;q=0.8", Some(Coding::Gzip)),
            ("br;q=0.8, gzip;q=0.8", Some(Coding::Brotli)),
            ("*", Some(Coding::Brotli)),
            ("*;q=0", None),
            ("br;q=0, *", Some(Coding::Gzip)),
            ("gzip;q=nonsense, br;q=0.1", Some(Coding::Brotli)),
        ] {
            assert_eq!(negotiate(input), want, "{input:?}");
        }
    }

    #[test]
    fn variant_tags_keep_weakness() {
        assert_eq!(variant_tag("\"abc\"", Coding::Brotli), "\"abc-br\"");
        assert_eq!(variant_tag("W/\"abc\"", Coding::Gzip), "W/\"abc-gz\"");
        assert_eq!(variant_tag("abc", Coding::Brotli), "abc");
    }
}
