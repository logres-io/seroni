//! Permission-denied / session-expired modal dialog (`ui-kit/components/permission-denied-dialog.md`).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, LIGHT_DISMISS, RenderCtx, escape_html, one_of, validate_id};
use crate::kit::icon::icon_named;

/// Dialog kind for a missing permission (HTTP 403).
pub const PERMISSION_DENIED_KIND_DENIED: &str = "denied";

/// Dialog kind for an expired or unauthenticated session.
pub const PERMISSION_DENIED_KIND_SESSION: &str = "session";

/// Picks the dialog kind (`"session"` or `"denied"`) from a server error message:
/// messages mentioning session, expiry, or authentication map to `"session"`,
/// everything else maps to `"denied"`.
#[must_use]
pub fn permission_denied_kind_of(message: &str) -> &'static str {
    let lower = message.to_lowercase();
    if lower.contains("session") || lower.contains("expired") || lower.contains("authenticated") {
        PERMISSION_DENIED_KIND_SESSION
    } else {
        PERMISSION_DENIED_KIND_DENIED
    }
}

/// Props for [`permission_denied_dialog`] (`permission-denied-dialog.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionDeniedDialogProps {
    /// Required element `id` on `<dialog>` (`{id}-title` and `{id}-desc` derive from it).
    #[serde(default)]
    pub id: String,
    /// Dialog kind: `"denied"` (default) or `"session"`.
    #[serde(default)]
    pub kind: String,
    /// Human-readable message explaining why access was refused.
    #[serde(default)]
    pub message: String,
    /// Optional required permission identifier rendered in the `"denied"` case.
    #[serde(default)]
    pub required_permission: String,
    /// Target URL for "Go to Dashboard" (required when `kind` is `"denied"`).
    #[serde(default)]
    pub home_url: String,
    /// Target URL for "Log In Again" (required when `kind` is `"session"`).
    #[serde(default)]
    pub login_url: String,
    /// When `true`, emits `data-init="el.showModal()"` so a server-patched dialog opens immediately.
    #[serde(default)]
    pub open: bool,
}

#[expect(
    clippy::panic,
    reason = "contract section 7: the kit names no application path; missing required URL must panic"
)]
fn required<'a>(rule: &str, value: &'a str) -> &'a str {
    if value.is_empty() {
        panic!("kit: {rule} (the kit names no application path; contract section 7)");
    }
    value
}

/// Renders the permission-denied or session-expired modal `<dialog>`
/// (`permission-denied-dialog.md`).
#[must_use]
pub fn permission_denied_dialog(ctx: &RenderCtx, p: &PermissionDeniedDialogProps) -> Html {
    let id = validate_id(&p.id);
    let kind = one_of(
        "permission-denied kind",
        &p.kind,
        PERMISSION_DENIED_KIND_DENIED,
        &[
            PERMISSION_DENIED_KIND_DENIED,
            PERMISSION_DENIED_KIND_SESSION,
        ],
    );
    let expired = kind == PERMISSION_DENIED_KIND_SESSION;
    let title_id = format!("{id}-title");
    let desc_id = format!("{id}-desc");
    let title = if expired {
        ctx.t("kit.permission_denied.expired_title")
    } else {
        ctx.t("kit.permission_denied.denied_title")
    };

    let mut b = HtmlBuf::new();
    b.open("dialog")
        .attr("id", id)
        .attr("data-preserve-attr", "open")
        .attr("class", "fc-dialog w-[26rem] max-w-[calc(100vw-2rem)]")
        .attr("role", "alertdialog")
        .attr("aria-labelledby", &title_id)
        .attr("aria-describedby", &desc_id);
    if expired {
        b.attr("closedby", "none")
            .attr("data-on:cancel", "evt.preventDefault()");
    } else {
        b.attr("closedby", "any")
            .attr("data-on:click", LIGHT_DISMISS);
    }
    if p.open {
        b.attr("data-init", "el.showModal()");
    }
    b.gt();

    b.open("div")
        .attr("class", "fc-dialog-header")
        .gt()
        .open("span")
        .attr("id", &title_id)
        .gt()
        .text(&title)
        .close("span")
        .close("div");

    b.open("div")
        .attr(
            "class",
            "fc-dialog-body flex flex-col items-center gap-3 text-center",
        )
        .gt();
    if expired {
        b.open("span")
            .attr(
                "class",
                "flex size-16 items-center justify-center rounded-full bg-yellow-500/15 text-yellow-600",
            )
            .gt();
        b.push(&icon_named(ctx, "clock", "size-7"));
        b.close("span");
    } else {
        b.open("span")
            .attr(
                "class",
                "flex size-16 items-center justify-center rounded-full bg-red-500/15 text-red-600",
            )
            .gt();
        b.push(&icon_named(ctx, "lock", "size-7"));
        b.close("span");
    }

    b.open("p")
        .attr("id", &desc_id)
        .attr("class", "text-[15px] leading-normal")
        .gt()
        .text(&p.message)
        .close("p");

    if !expired && !p.required_permission.is_empty() {
        let code = format!(
            r#"<code class="rounded bg-foreground/10 px-1.5 py-0.5 text-xs">{}</code>"#,
            escape_html(&p.required_permission)
        );
        let msg = ctx.html_message("kit.permission_denied.required", &[("permission", &code)]);
        b.open("p")
            .attr("class", "text-[13px] text-muted-foreground")
            .gt()
            .push(&msg)
            .close("p");
    }

    if !expired {
        b.open("p")
            .attr("class", "text-[13px] text-muted-foreground")
            .gt()
            .text(&ctx.t("kit.permission_denied.contact_admin"))
            .close("p");
    }
    b.close("div");

    b.open("div").attr("class", "fc-dialog-footer").gt();
    if expired {
        let login_url = required(
            "PermissionDeniedDialogProps.LoginURL (loginUrl) is required when kind is session",
            &p.login_url,
        );
        b.open("a")
            .attr("class", "fc-btn fc-btn-primary")
            .bool_attr("autofocus", true)
            .url_attr("href", login_url)
            .gt()
            .text(&ctx.t("kit.permission_denied.log_in_again"))
            .close("a");
    } else {
        let home_url = required(
            "PermissionDeniedDialogProps.HomeURL (homeUrl) is required when kind is denied",
            &p.home_url,
        );
        b.open("button")
            .attr("type", "button")
            .attr("class", "fc-btn fc-btn-text")
            .bool_attr("autofocus", true)
            .attr("data-on:click", "history.back()")
            .gt()
            .text(&ctx.t("kit.permission_denied.go_back"))
            .close("button");
        b.open("a")
            .attr("class", "fc-btn fc-btn-primary")
            .url_attr("href", home_url)
            .gt()
            .text(&ctx.t("kit.permission_denied.go_dashboard"))
            .close("a");
    }
    b.close("div");

    b.close("dialog");
    b.finish()
}
