//! Server-rendered pages that update the moment a push arrives (contract
//! `docs/contracts/server-rendered-ui.md` section 21).
//!
//! The service holds no stream. The `<fc-push>` element ([`crate::kit::push`]) listens at the
//! platform's push gateway from the browser, with a ticket this module's route mints for the
//! signed-in reader, and a push only makes the page ask the service for a fragment again.
//!
//! ```ignore
//! let views = Views::new(assets, ViewsConfig::default().with_push_gateway(gateway_url, env))?;
//! let live = PushListeners::new(&views, pushes, "https://orders.example.com")?;
//! live.register_routes(&mut router);
//! // in a page: the page asks for itself again when the board changes
//! let element = live.listener("board-live", "/orders", &["orders:board".to_owned()]);
//! ```

use std::sync::Arc;

use seroni_http::Router;
use seroni_push::{Pushes, TicketRoute};

use crate::html::Html;
use crate::kit::push::{PushListenerProps, push_listener};
use crate::views::{Views, ViewsError};

/// The path the ticket route hangs off unless [`PushListeners::with_prefix`] says otherwise.
pub const DEFAULT_PUSH_PREFIX: &str = "/ui";

/// What lets a server-rendered page update the moment a push arrives (contract section 21): the
/// service's ticket route, and the kit's [`push_listener`] with the views' gateway and that route
/// filled in. Cheap to clone.
#[derive(Clone)]
pub struct PushListeners {
    inner: Arc<Inner>,
}

struct Inner {
    gateway: String,
    loopback: bool,
    route: TicketRoute,
}

impl PushListeners {
    /// Builds the ticket route over the push module, which mints the tickets and holds the
    /// declared topic rules. The gateway is the one `views` was built with
    /// ([`crate::ViewsConfig::with_push_gateway`]); `public_base_url` is the address a browser
    /// reaches the service at, which the sessions' guard compares an `Origin` header with. The
    /// route is registered whether there is a gateway or not.
    ///
    /// # Errors
    ///
    /// [`ViewsError::Config`] when `public_base_url` is not an absolute URL.
    pub fn new(views: &Views, pushes: Pushes, public_base_url: &str) -> Result<Self, ViewsError> {
        Ok(Self {
            inner: Arc::new(Inner {
                gateway: views.push_gateway().to_owned(),
                loopback: views.push_gateway_is_loopback(),
                route: TicketRoute::new(pushes, public_base_url)
                    .and_then(|r| r.with_prefix(DEFAULT_PUSH_PREFIX))
                    .map_err(ViewsError::Config)?,
            }),
        })
    }

    /// Sets the path the ticket route hangs off (default `/ui`): `POST {prefix}/push/ticket`. It is
    /// literal segments (`(/[A-Za-z0-9_-]+)*`).
    ///
    /// # Errors
    ///
    /// [`ViewsError::Config`] for a prefix that is not literal path segments.
    pub fn with_prefix(self, prefix: &str) -> Result<Self, ViewsError> {
        if !is_literal_prefix(prefix) {
            return Err(ViewsError::Config(format!(
                "push prefix {prefix:?} is not literal path segments"
            )));
        }
        let route = self
            .inner
            .route
            .clone()
            .with_prefix(prefix)
            .map_err(ViewsError::Config)?;
        Ok(Self {
            inner: Arc::new(Inner {
                gateway: self.inner.gateway.clone(),
                loopback: self.inner.loopback,
                route,
            }),
        })
    }

    /// The path of the ticket route: `{prefix}/push/ticket`.
    #[must_use]
    pub fn ticket_path(&self) -> String {
        self.inner.route.path()
    }

    /// Whether the views have a gateway. Without one [`Self::listener`] renders nothing and the
    /// components that can use the gateway keep their stream.
    #[must_use]
    pub fn enabled(&self) -> bool {
        !self.inner.gateway.is_empty()
    }

    /// The kit's props of a listener with `id` that follows `topics` and, when a push arrives,
    /// fetches `refresh` (a local path; empty for a listener that only dispatches its event).
    /// `None` when there is no gateway.
    #[must_use]
    pub fn props(&self, id: &str, refresh: &str, topics: &[String]) -> Option<PushListenerProps> {
        self.enabled().then(|| PushListenerProps {
            id: id.to_owned(),
            gateway: self.inner.gateway.clone(),
            topics: topics.to_vec(),
            ticket_url: self.ticket_path(),
            event: String::new(),
            refresh: refresh.to_owned(),
            allow_loopback: self.inner.loopback,
        })
    }

    /// The element for a page: it follows `topics` and fetches `refresh` when a push arrives (the
    /// page's own path is the usual one: a page handler answers a Datastar request with the page
    /// fragment). Empty when there is no gateway. The topics are the server's choice for this
    /// reader; the ticket route still checks each against the declared rules.
    #[must_use]
    pub fn listener(&self, id: &str, refresh: &str, topics: &[String]) -> Html {
        self.props(id, refresh, topics)
            .map_or_else(Html::empty, |p| push_listener(&p))
    }

    /// The gateway and the ticket path a component in gateway mode needs besides its topic and its
    /// refresh path. `None` without a gateway.
    pub(crate) fn gateway_mode(&self) -> Option<(String, String, bool)> {
        self.enabled().then(|| {
            (
                self.inner.gateway.clone(),
                self.ticket_path(),
                self.inner.loopback,
            )
        })
    }

    /// Registers `POST {prefix}/push/ticket` on `router`: it requires a signed-in `Context`
    /// (`401` without one), the sessions' guard (`403 CROSS_ORIGIN_REQUEST`, `415`), and mints only
    /// what the declared rules allow: it is [`TicketRoute`] under the UI prefix, so the rule check
    /// is `Pushes::ticket_checked`, made once for this route and the API one.
    pub fn register_routes(&self, router: &mut Router) {
        self.inner.route.mount(router);
    }
}

/// Reports whether `prefix` is zero or more literal path segments.
pub(crate) fn is_literal_prefix(prefix: &str) -> bool {
    prefix.is_empty()
        || (prefix.starts_with('/')
            && prefix[1..].split('/').all(|seg| {
                !seg.is_empty()
                    && seg
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefixes_are_literal_segments() {
        for ok in ["", "/ui", "/app/ui", "/a_b-c"] {
            assert!(is_literal_prefix(ok), "{ok}");
        }
        for bad in ["/", "ui", "/ui/", "//ui", "/ui/{id}", "/u i", "/ui?x"] {
            assert!(!is_literal_prefix(bad), "{bad}");
        }
    }
}
