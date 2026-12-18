//! The progress component of a long-running operation on a server-rendered page, fed by the
//! long-run module (long-running-operations contract section 18, `ui-kit/components/long-run.md`).
//!
//! The component stays live in one of two ways (`long-run.md`, "Two ways to stay live"). With a
//! push gateway ([`PushListeners`]) and a run whose view names a topic it is **gateway mode**: the
//! component holds a push listener, the browser listens at the gateway, and each push fetches one
//! render from the refresh route, which answers a patch and ends. Otherwise it is **stream mode**:
//! the application's own stream (a Datastar stream built with [`crate::live_stream`]) renders the
//! run again on an interval, and its path is the `live` the application gives. A service hosts no
//! push stream (push contract section 18) in either.
//!
//! This module maps a run's view to the kit's props and serves the refresh route. The stream and
//! the cancel route of stream mode stay the application's, as before.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::body::Body;
use http::{Method, Response};
use seroni_core::Context;
use seroni_http::{HttpError, Request, RouteOptions, Router};
use seroni_longrun::{LongRuns, RunView};

use crate::html::{Html, RenderCtx};
use crate::kit::longrun::{LongRunProps, long_run};
use crate::push::{PushListeners, is_literal_prefix};
use crate::views::{Views, ViewsError};

/// The path the long-run routes hang off unless [`LongRunViews::with_prefix`] says otherwise.
pub const DEFAULT_LONG_RUN_PREFIX: &str = "/ui";

/// What the application adds to a run's view to show it: its own words and paths.
#[derive(Debug, Clone, Default)]
pub struct RunExtras {
    /// What the run is, for the reader ("Orders export"), by the run's kind; empty is the
    /// catalog's `kit.long_run.title`.
    pub title: String,
    /// Stream mode: the path of the application's stream that patches the component. Ignored in
    /// gateway mode.
    pub live: String,
    /// The path the cancel button posts to; given only when the viewer may cancel (the view's
    /// `can_cancel`), so it is ignored otherwise.
    pub cancel_action: String,
}

/// Names a run for the page: its title and paths, by the view.
pub type ExtrasFn = Arc<dyn Fn(&RunView) -> RunExtras + Send + Sync>;

/// Reads a run as the caller (the long-run module's read rule: `404` for a run the caller may not
/// read).
pub trait RunReader: Send + Sync + 'static {
    /// Reads run `id` as `cx`.
    fn view<'a>(
        &'a self,
        cx: &'a Context,
        id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<RunView, HttpError>> + Send + 'a>>;
}

impl RunReader for LongRuns {
    fn view<'a>(
        &'a self,
        cx: &'a Context,
        id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<RunView, HttpError>> + Send + 'a>> {
        Box::pin(LongRuns::view(self, cx, id))
    }
}

/// Maps a run's view to the kit's long-run component and serves the refresh route. Cheap to clone.
#[derive(Clone)]
pub struct LongRunViews {
    inner: Arc<Inner>,
}

struct Inner {
    views: Arc<Views>,
    prefix: String,
    push: Option<PushListeners>,
    extras: Option<ExtrasFn>,
}

impl LongRunViews {
    /// Builds the mapping over the page `views`, which render the refresh route's patch.
    #[must_use]
    pub fn new(views: Arc<Views>) -> Self {
        Self {
            inner: Arc::new(Inner {
                views,
                prefix: DEFAULT_LONG_RUN_PREFIX.to_owned(),
                push: None,
                extras: None,
            }),
        }
    }

    /// Sets the path the routes hang off (default `/ui`): `GET {prefix}/long-runs/{id}/refresh`.
    /// It is literal segments.
    ///
    /// # Errors
    ///
    /// [`ViewsError::Config`] for a prefix that is not literal path segments.
    pub fn with_prefix(self, prefix: &str) -> Result<Self, ViewsError> {
        if !is_literal_prefix(prefix) {
            return Err(ViewsError::Config(format!(
                "long-run prefix {prefix:?} is not literal path segments"
            )));
        }
        Ok(self.rebuilt(|i| i.prefix = prefix.to_owned()))
    }

    /// Puts the component in gateway mode when `listeners` has a push gateway and the run's view
    /// names a topic: the page then shows a change the moment its push arrives. Without a gateway,
    /// and for a run without a topic, the component keeps its stream. The reader's ticket is
    /// minted under the declared push rules, so declare the runs' topics with the push module
    /// (`seroni_longrun::own_topic_pattern`, `any_topic_pattern`): a reader no rule allows gets the
    /// element's 15 second fallback.
    #[must_use]
    pub fn with_push(self, listeners: &PushListeners) -> Self {
        self.rebuilt(|i| i.push = Some(listeners.clone()))
    }

    /// Names a run for the page: its title and the paths of the application's own routes.
    #[must_use]
    pub fn with_extras(
        self,
        extras: impl Fn(&RunView) -> RunExtras + Send + Sync + 'static,
    ) -> Self {
        self.rebuilt(|i| i.extras = Some(Arc::new(extras)))
    }

    fn rebuilt(self, change: impl FnOnce(&mut Inner)) -> Self {
        let mut inner = Inner {
            views: Arc::clone(&self.inner.views),
            prefix: self.inner.prefix.clone(),
            push: self.inner.push.clone(),
            extras: self.inner.extras.clone(),
        };
        change(&mut inner);
        Self {
            inner: Arc::new(inner),
        }
    }

    /// The id of the element the component of run `run` renders, which its patches replace.
    #[must_use]
    pub fn element_id(run: &str) -> String {
        format!("long-run-{run}")
    }

    /// The path of the refresh route of run `run`.
    #[must_use]
    pub fn refresh_path(&self, run: &str) -> String {
        format!("{}/long-runs/{run}/refresh", self.inner.prefix)
    }

    /// Maps a view to the kit's props (`long-run.md`): the view's fields, the application's
    /// [`RunExtras`], and in gateway mode the gateway, the run's topic, the ticket route and the
    /// refresh route in place of the stream. The cancel path is given only when the view's
    /// `can_cancel` is true; the result link is the view's, the result route, never a signed URL.
    #[must_use]
    pub fn props(&self, view: &RunView) -> LongRunProps {
        let extras = self
            .inner
            .extras
            .as_ref()
            .map(|f| f(view))
            .unwrap_or_default();
        let mut p = LongRunProps {
            id: Self::element_id(&view.id),
            title: extras.title,
            state: view.state.as_str().to_owned(),
            done: view.progress.done,
            total: view.progress.total,
            retrying: view.next_attempt_at.is_some(),
            cancel_requested: view.cancel_requested,
            ..LongRunProps::default()
        };
        let gateway = self
            .inner
            .push
            .as_ref()
            .and_then(PushListeners::gateway_mode);
        match (gateway, view.topic.as_deref()) {
            (Some((gateway, ticket_url, loopback)), Some(topic)) if !topic.is_empty() => {
                p.gateway = gateway;
                p.allow_loopback = loopback;
                p.topic = topic.to_owned();
                p.ticket_url = ticket_url;
                p.refresh = self.refresh_path(&view.id);
            }
            _ => p.live = extras.live,
        }
        if view.can_cancel {
            p.cancel_action = extras.cancel_action;
        }
        if let Some(e) = &view.error {
            p.error_message.clone_from(&e.message);
        }
        if let Some(o) = &view.result_object {
            p.result_href = o.href.clone().unwrap_or_default();
            p.result_name = o.file_name.clone().unwrap_or_default();
        }
        p
    }

    /// Renders a view in hand (the one a start answered, or one just read). The view must have
    /// been answered to the reader of the page: its `can_cancel` decides the button.
    #[must_use]
    pub fn component(&self, ctx: &RenderCtx, view: &RunView) -> Html {
        long_run(ctx, &self.props(view))
    }

    /// Registers `GET {prefix}/long-runs/{id}/refresh` on `router`: one render of the component as
    /// a Datastar patch by id (a morph), then the response ends; it holds no connection. It reads
    /// the run as the caller (`reader`'s read rule) and requires a signed-in `Context`. A final
    /// state is rendered like any other: its render holds no listener, so the browser stops
    /// listening.
    pub fn register_routes(&self, router: &mut Router, reader: Arc<dyn RunReader>) {
        let this = self.clone();
        router.route(
            Method::GET,
            &format!("{}/long-runs/{{id}}/refresh", self.inner.prefix),
            Arc::new(move |req: Request| {
                let this = this.clone();
                let reader = Arc::clone(&reader);
                Box::pin(async move { this.serve_refresh(&*reader, &req).await })
            }),
            RouteOptions {
                require_context: true,
                registrant: "ui-long-runs".to_owned(),
                ..RouteOptions::default()
            },
        );
    }

    async fn serve_refresh(
        &self,
        reader: &dyn RunReader,
        req: &Request,
    ) -> Result<Response<Body>, HttpError> {
        let Some(cx) = req.context() else {
            return Err(HttpError::unauthenticated("authentication required"));
        };
        let id = req.path_param("id").unwrap_or_default();
        let view = reader.view(cx, id).await?;
        let ctx = self.inner.views.render_ctx(&req.headers, None, None);
        let html = self.component(&ctx, &view);
        self.inner
            .views
            .stream(|p| p.outer(&html).map(|_| ()))
            .map_err(|_| HttpError::internal())
    }
}
