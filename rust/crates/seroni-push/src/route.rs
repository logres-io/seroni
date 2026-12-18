//! The ticket route (push contract section 6.4a): `POST {prefix}/push/ticket`, body
//! `{"topics": [...]}`, answer `200 {"ticket": "..."}` with `Cache-Control: no-store`.
//!
//! It is authenticated as the service's other routes are (a session or a bearer token gives the
//! `Context`) and calls [`Pushes::ticket_checked`] and nothing else, so no topic is minted that a
//! declared rule does not allow. The server-rendered UI's route (`seroni_ui::PushListeners`) is
//! this route under the UI prefix.
//!
//! ```ignore
//! TicketRoute::new(pushes, "https://orders.example.com")?.mount(&mut router); // POST /api/push/ticket
//! ```

use std::sync::Arc;

use http::header::CACHE_CONTROL;
use http::{HeaderValue, Method, StatusCode};
use serde::{Deserialize, Serialize};
use seroni_http::{
    CsrfGuard, HandlerResult, HttpError, Request, RouteOptions, Router, json_response,
};
use url::Url;

use crate::pushes::{CheckedTicketError, Pushes};

/// The prefix the route hangs off unless [`TicketRoute::with_prefix`] says otherwise.
pub const DEFAULT_API_PREFIX: &str = "/api";

/// Bounds the body: 100 topics of 255 characters with their JSON.
const MAX_BODY: usize = 64 << 10;

const NOT_A_TOPIC: &str = "A topic is not a push topic of this application.";
const FORBIDDEN: &str = "You may not follow one of these topics.";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Body {
    #[serde(default)]
    topics: Vec<String>,
}

#[derive(Serialize)]
struct Answer {
    ticket: String,
}

/// The checked ticket route. Cheap to clone. The sessions' cross-origin guard is on unless
/// [`Self::without_cross_origin_guard`] says otherwise.
#[derive(Clone)]
pub struct TicketRoute {
    pushes: Pushes,
    prefix: String,
    guard: Option<CsrfGuard>,
}

impl TicketRoute {
    /// A route over `pushes` at [`DEFAULT_API_PREFIX`], behind the sessions' cross-origin guard
    /// (`CsrfGuard::sessions_guard`): a post must be same-origin by `Sec-Fetch-Site` or by an
    /// `Origin` equal to `public_base_url`, the address a browser reaches the service at, and its
    /// body JSON.
    ///
    /// # Errors
    ///
    /// A message when `public_base_url` is not an absolute URL.
    pub fn new(pushes: Pushes, public_base_url: &str) -> Result<Self, String> {
        let base = Url::parse(public_base_url)
            .map_err(|_| "the public base URL must be an absolute URL".to_owned())?;
        Ok(Self {
            pushes,
            prefix: DEFAULT_API_PREFIX.to_owned(),
            guard: Some(CsrfGuard::sessions_guard(&base)),
        })
    }

    /// Turns the cross-origin guard off. Only for a service whose callers authenticate with bearer
    /// tokens, never with a cookie session: under a cookie session the guard is what stops another
    /// site posting as the signed-in reader.
    #[must_use]
    pub fn without_cross_origin_guard(mut self) -> Self {
        self.guard = None;
        self
    }

    /// Sets the prefix (literal path segments, or empty).
    ///
    /// # Errors
    ///
    /// A message for a prefix that is not literal path segments.
    pub fn with_prefix(mut self, prefix: &str) -> Result<Self, String> {
        let ok = prefix.is_empty()
            || (prefix.starts_with('/')
                && prefix[1..].split('/').all(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                }));
        if !ok {
            return Err(format!(
                "push prefix {prefix:?} is not literal path segments"
            ));
        }
        prefix.clone_into(&mut self.prefix);
        Ok(self)
    }

    /// The path of the route: `{prefix}/push/ticket`.
    #[must_use]
    pub fn path(&self) -> String {
        format!("{}/push/ticket", self.prefix)
    }

    /// Registers the route on `router`; it requires a `Context` (`401` without one).
    pub fn mount(&self, router: &mut Router) {
        let this = self.clone();
        router.route(
            Method::POST,
            &self.path(),
            Arc::new(move |req: Request| {
                let this = this.clone();
                Box::pin(async move { this.handle(&req) })
            }),
            RouteOptions {
                require_context: true,
                max_body_bytes: Some(MAX_BODY),
                registrant: "push".to_owned(),
                ..RouteOptions::default()
            },
        );
    }

    /// Answers one request: the guard, the body, the checked mint. A refusal names no topic and
    /// nothing here logs a ticket or a topic.
    ///
    /// # Errors
    ///
    /// `403 CROSS_ORIGIN_REQUEST`/`415` from the guard, `401` without a `Context`, `400 VALIDATION`,
    /// `403 TOPIC_FORBIDDEN`, `500` when the ticket cannot be signed.
    pub fn handle(&self, req: &Request) -> HandlerResult {
        if let Some(guard) = &self.guard {
            guard.check(
                &req.method,
                &req.raw_path,
                &req.headers,
                req.body.len(),
                false,
            )?;
        }
        let Some(cx) = req.context() else {
            return Err(HttpError::unauthenticated("authentication required"));
        };
        let body: Body = req.json()?;
        let ticket = self
            .pushes
            .ticket_checked(cx, &body.topics)
            .map_err(|e| match e {
                CheckedTicketError::Invalid => HttpError::validation(NOT_A_TOPIC),
                CheckedTicketError::Forbidden => HttpError::forbidden("TOPIC_FORBIDDEN", FORBIDDEN),
                CheckedTicketError::Sign => HttpError::internal(),
            })?;
        let mut resp = json_response(StatusCode::OK, &Answer { ticket })?;
        resp.headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Ok(resp)
    }
}
