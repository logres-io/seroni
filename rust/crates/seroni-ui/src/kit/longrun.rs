//! The progress component of one long-running operation (`ui-kit/components/long-run.md`): its
//! state, progress, failure, result and cancel button, patched by the server while the run is
//! active.

use serde::Deserialize;
use seroni_i18n::args;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, validate_id, validate_path};
use crate::kit::button::{ButtonProps, button};
use crate::kit::display::{AlertProps, ProgressProps, TagProps, alert, progress, tag};
use crate::kit::push::{gateway_listener, push_listener};

/// A run's states as its view names them, with the tag severity and the catalog key of each
/// (`long-run.md`; long-running-operations contract section 3.2).
const STATES: [(&str, &str, &str); 5] = [
    ("QUEUED", "secondary", "kit.long_run.state.queued"),
    ("RUNNING", "info", "kit.long_run.state.running"),
    ("SUCCEEDED", "success", "kit.long_run.state.succeeded"),
    ("FAILED", "danger", "kit.long_run.state.failed"),
    ("CANCELLED", "warn", "kit.long_run.state.cancelled"),
];

/// Props for [`long_run`]: a run's view (long-running-operations contract section 12.1) as the
/// component shows it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LongRunProps {
    /// The element id a patch replaces (required).
    #[serde(default)]
    pub id: String,
    /// What the run is, for the reader; empty is the catalog's `kit.long_run.title`.
    #[serde(default)]
    pub title: String,
    /// `QUEUED`, `RUNNING`, `SUCCEEDED`, `FAILED` or `CANCELLED`; anything else is refused.
    #[serde(default)]
    pub state: String,
    /// The view's progress so far.
    #[serde(default)]
    pub done: i64,
    /// The whole; 0 is unknown.
    #[serde(default)]
    pub total: i64,
    /// A failed step is waiting to be tried again.
    #[serde(default)]
    pub retrying: bool,
    /// A cancellation was asked for and the run has not stopped yet.
    #[serde(default)]
    pub cancel_requested: bool,
    /// The view's error message, shown for `FAILED`.
    #[serde(default)]
    pub error_message: String,
    /// The result route (never a signed URL).
    #[serde(default)]
    pub result_href: String,
    /// The result's file name; empty shows the catalog's `kit.long_run.download`.
    #[serde(default)]
    pub result_name: String,
    /// The path the cancel button posts to; empty when the viewer may not cancel.
    #[serde(default)]
    pub cancel_action: String,
    /// Stream mode: the path of the stream that patches the component while the run is active.
    /// Not given together with the four gateway-mode props.
    #[serde(default)]
    pub live: String,
    /// Gateway mode: the push gateway's base URL (`push-listener.md`, Checks).
    #[serde(default)]
    pub gateway: String,
    /// Gateway mode: the run's push topic, the view's `topic`.
    #[serde(default)]
    pub topic: String,
    /// Gateway mode: the local path of the service's ticket route.
    #[serde(default)]
    pub ticket_url: String,
    /// Gateway mode: the local path that answers one render of the component.
    #[serde(default)]
    pub refresh: String,
    /// Gateway mode: the push listener's `allow_loopback` (`push-listener.md`, Checks): `gateway`
    /// may be plain `http` on `localhost` or `127.0.0.1`. Set by the application's wiring in local
    /// and test only; read only in gateway mode.
    #[serde(default)]
    pub allow_loopback: bool,
    /// Extra classes.
    #[serde(default)]
    pub class: String,
}

/// The state's severity and catalog key. Refuses an unknown state and a negative count.
#[expect(
    clippy::panic,
    reason = "contract section 3 rule 5: an unknown state or a negative count is a programming error and must panic"
)]
fn checked_state(p: &LongRunProps) -> (&'static str, &'static str) {
    let Some((_, severity, key)) = STATES.iter().find(|(name, _, _)| *name == p.state) else {
        panic!(
            "kit: unknown long-run state {:?} (contract section 3 rule 5: an unknown variant or size is refused)",
            p.state
        );
    };
    if p.done < 0 || p.total < 0 {
        panic!(
            "kit: long-run counts must not be negative (done {}, total {})",
            p.done, p.total
        );
    }
    (severity, key)
}

/// Renders the state, progress, failure, result and cancel button of one long-running operation
/// (`long-run.md`). While the run is active it is live in one of two ways: its own stream (`live`)
/// or a push listener (the four gateway props).
#[must_use]
pub fn long_run(ctx: &RenderCtx, p: &LongRunProps) -> Html {
    let (severity, state_key) = checked_state(p);
    let running = p.state == "RUNNING";
    // A state the run can still leave: the bar, the stream and the cancel button are shown.
    let active = running || p.state == "QUEUED";
    let id = validate_id(&p.id);
    let title_id = format!("{id}-title");
    let title = if p.title.is_empty() {
        ctx.t("kit.long_run.title")
    } else {
        p.title.clone()
    };
    // The four gateway-mode props are checked in every state, though the listener is rendered
    // only while the run is active; a component is live in one way.
    let listener = gateway_listener(
        &p.id,
        &p.live,
        &p.gateway,
        &p.topic,
        &p.ticket_url,
        &p.refresh,
        p.allow_loopback,
    );
    let live = if p.live.is_empty() || !active {
        ""
    } else {
        validate_path(&p.live)
    };
    let cancel = if p.cancel_action.is_empty() || !active || p.cancel_requested {
        ""
    } else {
        validate_path(&p.cancel_action)
    };
    let result = if p.state == "SUCCEEDED" {
        p.result_href.as_str()
    } else {
        ""
    };

    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", &cx(&["fc-long-run", &p.class]))
        .attr("id", id)
        .attr("data-state", &p.state.to_lowercase())
        .attr("role", "group")
        .attr("aria-labelledby", &title_id);
    if !live.is_empty() {
        b.attr("data-live-url", live).attr(
            "data-init",
            "@get(el.dataset.liveUrl, {retry: 'always', retryMaxCount: Infinity})",
        );
    }
    b.gt();

    if active && let Some(listener) = &listener {
        b.push(&push_listener(listener));
    }

    b.open("div").attr("class", "fc-long-run-head").gt();
    b.open("span")
        .attr("class", "fc-long-run-title")
        .attr("id", &title_id)
        .gt()
        .text(&title)
        .close("span");
    b.open("span").attr("role", "status").gt();
    b.push(&tag(
        ctx,
        &TagProps {
            severity: severity.to_owned(),
            label: ctx.t(state_key),
        },
    ));
    b.close("span");
    b.close("div");

    if active {
        // Indeterminate while queued or while the whole is unknown.
        let mut bar = ProgressProps {
            label: title,
            ..ProgressProps::default()
        };
        if running && p.total > 0 {
            #[expect(
                clippy::cast_precision_loss,
                reason = "a progress bar's value; counts beyond 2^53 lose nothing a reader can see"
            )]
            {
                bar.value = Some(p.done.min(p.total) as f64);
                bar.max = p.total as f64;
            }
        }
        b.push(&progress(ctx, &bar));
    }

    let done = p.done.to_string();
    let total = p.total.to_string();
    let count = if p.total > 0 {
        ctx.t_args(
            "kit.long_run.count",
            &args([("done", &done), ("total", &total)]),
        )
    } else if p.done > 0 {
        ctx.t_args("kit.long_run.count_unknown", &args([("done", &done)]))
    } else {
        String::new()
    };
    if !count.is_empty() {
        b.open("p")
            .attr("class", "fc-long-run-count")
            .gt()
            .text(&count)
            .close("p");
    }
    if running && p.retrying {
        b.open("p")
            .attr("class", "fc-long-run-note")
            .gt()
            .text(&ctx.t("kit.long_run.retrying"))
            .close("p");
    }
    if active && p.cancel_requested {
        b.open("p")
            .attr("class", "fc-long-run-note")
            .gt()
            .text(&ctx.t("kit.long_run.stopping"))
            .close("p");
    }
    if p.state == "FAILED" {
        b.push(&alert(
            ctx,
            &AlertProps {
                variant: "destructive".to_owned(),
                icon: "circle-x".to_owned(),
                title: ctx.t("kit.long_run.failed"),
                description: p.error_message.clone(),
                ..AlertProps::default()
            },
            &Html::empty(),
        ));
    }
    if !result.is_empty() || !cancel.is_empty() {
        b.open("div").attr("class", "fc-long-run-actions").gt();
        if !result.is_empty() {
            let label = if p.result_name.is_empty() {
                ctx.t("kit.long_run.download")
            } else {
                p.result_name.clone()
            };
            b.push(&button(
                ctx,
                &ButtonProps {
                    variant: "outline".to_owned(),
                    size: "sm".to_owned(),
                    href: result.to_owned(),
                    icon: "download".to_owned(),
                    ..ButtonProps::default()
                },
                &Html::text(&label),
            ));
        }
        if !cancel.is_empty() {
            b.push(&button(
                ctx,
                &ButtonProps {
                    variant: "outline".to_owned(),
                    size: "sm".to_owned(),
                    icon: "ban".to_owned(),
                    attrs: Attrs::new().set("data-action", cancel).set(
                        "data-on:click",
                        "@post(el.dataset.action, {retryMaxCount: 0})",
                    ),
                    ..ButtonProps::default()
                },
                &Html::text(&ctx.t("kit.long_run.cancel")),
            ));
        }
        b.close("div");
    }
    b.close("div");
    b.finish()
}
