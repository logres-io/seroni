//! Overlay components: modal [`dialog`], [`confirm_dialog`], [`form_dialog`], [`alert_dialog`],
//! edge [`sheet`], and non-modal [`drawer`] / [`drawer_content`]
//! (`ui-kit/components/dialog.md`, `confirm-dialog.md`, `form-dialog.md`, `alert-dialog.md`,
//! `sheet.md`, `drawer.md`).

use serde::Deserialize;

use crate::html::{
    Attrs, CLOSE_DIALOG, Html, HtmlBuf, LIGHT_DISMISS, RenderCtx, SUBMIT_FORM, cx, one_of, pick,
    validate_id, validate_signal,
};
use crate::kit::button::button_classes;
use crate::kit::common::or_default;
use crate::kit::icon::icon_named;

const DIALOG_OVERLAY: &str = "fixed inset-0 z-50 size-full max-h-none max-w-none items-start justify-center overflow-y-auto bg-background/80 p-4 text-foreground backdrop-blur-sm open:flex opacity-0 open:opacity-100 starting:open:opacity-0 [transition:opacity_200ms_ease-out,display_200ms_allow-discrete]";
const DIALOG_DARK_MASK: &str =
    "[&]:w-screen [&]:bg-[rgb(15_23_42/0.4)] [&]:backdrop-blur-none backdrop:bg-transparent";
const DIALOG_CONTENT: &str = "relative my-auto flex w-full max-w-lg flex-col gap-4 rounded-xl border border-border bg-card p-6 text-card-foreground shadow-sm scale-95 opacity-0 in-[[open]]:scale-100 in-[[open]]:opacity-100 starting:in-[[open]]:scale-95 starting:in-[[open]]:opacity-0 [transition:scale_200ms_ease-out,opacity_200ms_ease-out]";
const DIALOG_HEADER: &str = "flex flex-col gap-1.5";
const DIALOG_TITLE: &str = "text-lg leading-none font-semibold";
const DIALOG_DESCRIPTION: &str = "text-sm text-muted-foreground";
const DIALOG_FOOTER: &str = "flex flex-wrap items-center justify-end gap-2";
const DIALOG_CLOSE_EXTRA: &str =
    "absolute top-3 right-3 [&]:size-8 [&]:rounded-full text-muted-foreground";

const SHEET_OVERLAY: &str = "fixed inset-0 z-50 size-full max-h-none max-w-none overflow-hidden bg-background/80 text-foreground backdrop-blur-sm open:flex opacity-0 open:opacity-100 starting:open:opacity-0 [transition:opacity_200ms_ease-out,display_200ms_allow-discrete]";
const SHEET_CONTENT: &str = "flex flex-col gap-4 overflow-y-auto border-border bg-card p-6 text-card-foreground shadow-sm [transition:translate_200ms_ease-out]";

const ALERT_DESTRUCTIVE_CLASSES: &str = "grid w-full grid-cols-[0_1fr] items-start gap-y-1 rounded-lg border bg-background px-4 py-3 text-sm has-[>svg]:grid-cols-[1rem_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-0.5 border-destructive/50 text-destructive";

const SNAPSHOT_EXPR: &str = "new URLSearchParams(new FormData(el)).toString()";

const DIALOG_WIDTHS: [(&str, &str); 3] = [
    ("default", ""),
    ("narrow", "[&]:max-w-[450px]"),
    ("wide", "[&]:max-w-[700px]"),
];

const SHEET_SIDES: [(&str, &str); 4] = [
    (
        "left",
        "mr-auto h-full w-full max-w-sm border-r -translate-x-full in-[[open]]:translate-x-0 starting:in-[[open]]:-translate-x-full",
    ),
    (
        "right",
        "ml-auto h-full w-full max-w-sm border-l translate-x-full in-[[open]]:translate-x-0 starting:in-[[open]]:translate-x-full",
    ),
    (
        "top",
        "mb-auto max-h-full w-full border-b -translate-y-full in-[[open]]:translate-y-0 starting:in-[[open]]:-translate-y-full",
    ),
    (
        "bottom",
        "mt-auto max-h-full w-full border-t translate-y-full in-[[open]]:translate-y-0 starting:in-[[open]]:translate-y-full",
    ),
];

const DRAWER_SIZES: [(&str, &str); 3] = [
    ("default", ""),
    ("wide", "fc-drawer-wide"),
    ("two-thirds", "fc-drawer-two-thirds"),
];

/// Hidden `<input type="hidden">` field carried by a dialog form.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HiddenField {
    /// Input `name` attribute.
    #[serde(default)]
    pub name: String,
    /// Input `value` attribute.
    #[serde(default)]
    pub value: String,
    /// Extra HTML attributes spread onto the `<input>` (e.g. `data-attr:value`).
    #[serde(default)]
    pub attrs: Attrs,
}

/// Props for [`dialog`] (`dialog.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogProps {
    /// Required element `id` used by triggers (`open_modal(id)`) and `aria-*` ids.
    #[serde(default)]
    pub id: String,
    /// Dialog heading text (`{id}-title`).
    #[serde(default)]
    pub title: String,
    /// Optional description text (`{id}-desc`).
    #[serde(default)]
    pub description: String,
    /// Backdrop mask style (`"frosted"` default or `"dark"`).
    #[serde(default)]
    pub mask: String,
    /// Content width (`"default"`, `"narrow"`, or `"wide"`).
    #[serde(default)]
    pub width: String,
    /// When `true`, disables light dismiss (clicking the mask does not close the dialog).
    #[serde(default)]
    pub persistent: bool,
    /// When `true`, renders the top-right close (`×`) button.
    #[serde(default)]
    pub closable: bool,
    /// Optional ARIA role (e.g. `"alertdialog"`).
    #[serde(default)]
    pub role: String,
    /// Extra HTML attributes spread onto the `<dialog>`.
    #[serde(default)]
    pub attrs: Attrs,
}

/// Renders a full-viewport modal `<dialog>` (`dialog.md`).
#[must_use]
pub fn dialog(ctx: &RenderCtx, p: &DialogProps, slot: &Html, footer: &Html) -> Html {
    let id = validate_id(&p.id);
    let mask = one_of("dialog mask", &p.mask, "frosted", &["frosted", "dark"]);
    let overlay_cls = if mask == "dark" {
        cx(&[DIALOG_OVERLAY, DIALOG_DARK_MASK])
    } else {
        DIALOG_OVERLAY.to_owned()
    };
    let content_cls = cx(&[
        DIALOG_CONTENT,
        pick("dialog width", &DIALOG_WIDTHS, &p.width, "default"),
    ]);
    let title_id = format!("{id}-title");
    let desc_id = format!("{id}-desc");

    let mut b = HtmlBuf::new();
    b.open("dialog")
        .attr("id", id)
        .attr("data-preserve-attr", "open")
        .opt_attr("role", &p.role);
    b.attr("aria-labelledby", &title_id);
    if !p.description.is_empty() {
        b.attr("aria-describedby", &desc_id);
    }
    if !p.persistent {
        b.attr("data-on:click", LIGHT_DISMISS);
    }
    b.attr("class", &overlay_cls).spread_attrs(&p.attrs).gt();

    b.open("div").attr("class", &content_cls).gt();
    b.open("div").attr("class", DIALOG_HEADER).gt();
    b.open("h2")
        .attr("id", &title_id)
        .attr("class", DIALOG_TITLE)
        .gt()
        .text(&p.title)
        .close("h2");
    if !p.description.is_empty() {
        b.open("p")
            .attr("id", &desc_id)
            .attr("class", DIALOG_DESCRIPTION)
            .gt()
            .text(&p.description)
            .close("p");
    }
    b.close("div");

    if p.closable {
        let close_cls = cx(&[&button_classes("ghost", "icon"), DIALOG_CLOSE_EXTRA]);
        b.open("button")
            .attr("type", "button")
            .attr("class", &close_cls)
            .attr("aria-label", &ctx.t("kit.dialog.close"))
            .attr("data-on:click", CLOSE_DIALOG)
            .gt();
        b.push(&icon_named(ctx, "x", "size-[1.1rem]"));
        b.close("button");
    }

    b.push(slot);

    if !footer.is_empty() {
        b.open("div").attr("class", DIALOG_FOOTER).gt();
        b.push(footer);
        b.close("div");
    }

    b.close("div").close("dialog");
    b.finish()
}

/// Props for [`confirm_dialog`] (`confirm-dialog.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmDialogProps {
    /// Required element `id` on `<dialog>`.
    #[serde(default)]
    pub id: String,
    /// Form POST action URL (URL-checked).
    #[serde(default)]
    pub action: String,
    /// Dialog header title (`{id}-title`).
    #[serde(default)]
    pub title: String,
    /// Confirmation message text.
    #[serde(default)]
    pub message: String,
    /// Label of the submit button.
    #[serde(default)]
    pub confirm_label: String,
    /// Visual tone (`"default"`, `"danger"`, or `"warn"`).
    #[serde(default)]
    pub tone: String,
    /// Hidden inputs submitted with the form.
    #[serde(default)]
    pub hidden: Vec<HiddenField>,
    /// Extra HTML attributes spread onto the `<form>`.
    #[serde(default)]
    pub form_attrs: Attrs,
}

/// Renders a confirm-then-POST native modal dialog (`confirm-dialog.md`).
#[must_use]
pub fn confirm_dialog(ctx: &RenderCtx, p: &ConfirmDialogProps) -> Html {
    let id = validate_id(&p.id);
    let tone = one_of(
        "confirm tone",
        &p.tone,
        "default",
        &["default", "danger", "warn"],
    );
    let confirm_cls = match tone {
        "danger" => "fc-btn fc-btn-danger",
        "warn" => "fc-btn fc-btn-warn",
        _ => "fc-btn fc-btn-primary",
    };
    let icon_cls = if tone == "danger" {
        "size-6 mt-0.5 shrink-0 text-red-600"
    } else {
        "size-6 mt-0.5 shrink-0 text-amber-600"
    };
    let title_id = format!("{id}-title");

    let mut b = HtmlBuf::new();
    b.open("dialog")
        .attr("id", id)
        .attr("data-preserve-attr", "open")
        .attr("class", "fc-dialog w-[28rem] max-w-[calc(100vw-2rem)]")
        .attr("closedby", "any")
        .attr("aria-labelledby", &title_id)
        .attr("data-on:click", LIGHT_DISMISS)
        .gt();

    b.open("form")
        .attr("method", "post")
        .url_attr("action", &p.action)
        .spread_attrs(&p.form_attrs)
        .gt();

    b.open("div")
        .attr("class", "fc-dialog-header")
        .gt()
        .open("span")
        .attr("id", &title_id)
        .gt()
        .text(&p.title)
        .close("span")
        .close("div");

    b.open("div")
        .attr(
            "class",
            "fc-dialog-body flex items-start gap-3 text-subtle-foreground",
        )
        .gt();
    b.push(&icon_named(ctx, "triangle-alert", icon_cls));
    b.open("p").gt().text(&p.message).close("p");
    b.close("div");

    for h in &p.hidden {
        b.open("input")
            .attr("type", "hidden")
            .attr("name", &h.name)
            .attr("value", &h.value)
            .spread_attrs(&h.attrs)
            .gt();
    }

    b.open("div").attr("class", "fc-dialog-footer").gt();
    b.open("button")
        .attr("type", "button")
        .attr("class", "fc-btn fc-btn-text")
        .bool_attr("autofocus", true)
        .attr("data-on:click", CLOSE_DIALOG)
        .gt()
        .text(&ctx.t("kit.dialog.cancel"))
        .close("button");
    b.open("button")
        .attr("type", "submit")
        .attr("class", confirm_cls)
        .gt()
        .text(&p.confirm_label)
        .close("button");
    b.close("div");

    b.close("form").close("dialog");
    b.finish()
}

/// Props for [`sheet`] (`sheet.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SheetProps {
    /// Required element `id` on `<dialog>`.
    #[serde(default)]
    pub id: String,
    /// Edge the sheet slides from (`"right"` default, `"left"`, `"top"`, or `"bottom"`).
    #[serde(default)]
    pub side: String,
    /// Sheet heading text (`{id}-title`).
    #[serde(default)]
    pub title: String,
    /// Optional description text.
    #[serde(default)]
    pub description: String,
    /// Extra CSS classes appended to the sliding panel (e.g. width overrides).
    #[serde(default)]
    pub class: String,
}

/// Renders a modal `<dialog>` with a sliding edge panel (`sheet.md`).
#[must_use]
pub fn sheet(_ctx: &RenderCtx, p: &SheetProps, slot: &Html, footer: &Html) -> Html {
    let id = validate_id(&p.id);
    let title_id = format!("{id}-title");
    let panel_cls = cx(&[
        SHEET_CONTENT,
        pick("sheet side", &SHEET_SIDES, &p.side, "right"),
        &p.class,
    ]);

    let mut b = HtmlBuf::new();
    b.open("dialog")
        .attr("id", id)
        .attr("data-preserve-attr", "open")
        .attr("aria-labelledby", &title_id)
        .attr("data-on:click", LIGHT_DISMISS)
        .attr("class", SHEET_OVERLAY)
        .gt();

    b.open("div").attr("class", &panel_cls).gt();
    b.open("div").attr("class", DIALOG_HEADER).gt();
    b.open("h2")
        .attr("id", &title_id)
        .attr("class", DIALOG_TITLE)
        .gt()
        .text(&p.title)
        .close("h2");
    if !p.description.is_empty() {
        b.open("p")
            .attr("class", DIALOG_DESCRIPTION)
            .gt()
            .text(&p.description)
            .close("p");
    }
    b.close("div");

    b.open("div").attr("class", "flex-1").gt();
    b.push(slot);
    b.close("div");

    if !footer.is_empty() {
        b.open("div").attr("class", DIALOG_FOOTER).gt();
        b.push(footer);
        b.close("div");
    }

    b.close("div").close("dialog");
    b.finish()
}

/// Props for [`drawer`] and [`drawer_content`] (`drawer.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DrawerProps {
    /// Optional frame `id` (also makes the title focusable as `{id}-title` with `tabindex="-1"`).
    #[serde(default)]
    pub id: String,
    /// Required camelCase Datastar signal holding the selected record id (empty = closed).
    #[serde(default)]
    pub signal: String,
    /// Accessible landmark label (`aria-label`) on `<aside>`.
    #[serde(default)]
    pub label: String,
    /// Drawer width (`"default"`, `"wide"`, or `"two-thirds"`).
    #[serde(default)]
    pub size: String,
    /// Static drawer title (used when `title_signal` is empty).
    #[serde(default)]
    pub title: String,
    /// Static drawer subtitle (used when `subtitle_signal` is empty).
    #[serde(default)]
    pub subtitle: String,
    /// Optional Datastar signal name bound via `data-text` to the title.
    #[serde(default)]
    pub title_signal: String,
    /// Optional Datastar signal name bound via `data-text` to the subtitle.
    #[serde(default)]
    pub subtitle_signal: String,
    /// Optional `id` on `.fc-drawer-body` for server-patched body updates.
    #[serde(default)]
    pub body_id: String,
}

/// Renders a non-modal record drawer over a list (`drawer.md`).
#[must_use]
pub fn drawer(ctx: &RenderCtx, p: &DrawerProps, slot: &Html, extras: &Html, footer: &Html) -> Html {
    let sig = validate_signal(&p.signal);
    let cls = cx(&[
        "fc-drawer",
        pick("drawer size", &DRAWER_SIZES, &p.size, "default"),
    ]);
    let show_expr = format!("${sig} !== ''");
    let escape_expr = format!(
        "evt.key === 'Escape' && ${sig} !== '' && !document.querySelector('dialog[open]:not([data-drawer]), [popover]:popover-open') && (${sig} = '')"
    );

    let mut b = HtmlBuf::new();
    b.open("aside");
    if !p.id.is_empty() {
        b.attr("id", validate_id(&p.id));
    }
    b.attr("class", &cls)
        .attr("role", "complementary")
        .attr("aria-label", &p.label)
        .bool_attr("data-drawer", true)
        .attr("style", "display: none")
        .attr("data-show", &show_expr)
        .attr("data-on:keydown__window", &escape_expr)
        .gt();
    b.push(&drawer_content(ctx, p, slot, extras, footer));
    b.close("aside");
    b.finish()
}

/// Renders the inner contents of a [`drawer`] (`drawer.md`, part `drawer-content`), suitable for
/// inner-patching into a server-loaded drawer frame.
#[must_use]
pub fn drawer_content(
    ctx: &RenderCtx,
    p: &DrawerProps,
    slot: &Html,
    extras: &Html,
    footer: &Html,
) -> Html {
    let sig = validate_signal(&p.signal);
    let close_expr = format!("${sig} = ''");

    let mut b = HtmlBuf::new();
    b.open("button")
        .attr("type", "button")
        .attr(
            "class",
            "fc-icon-btn absolute top-[1.1rem] right-[1.1rem] z-10",
        )
        .attr("aria-label", &ctx.t("kit.dialog.close"))
        .attr("data-on:click", &close_expr)
        .gt();
    b.push(&icon_named(ctx, "x", "size-[1.2rem]"));
    b.close("button");

    b.open("header")
        .attr("class", "fc-drawer-header pr-14")
        .gt();
    b.open("div").attr("class", "fc-drawer-titles").gt();
    b.open("div").attr("class", "min-w-0").gt();

    b.open("h2");
    if !p.id.is_empty() {
        let title_id = format!("{}-title", validate_id(&p.id));
        b.attr("id", &title_id).attr("tabindex", "-1");
    }
    b.attr("class", "fc-drawer-title");
    if !p.title_signal.is_empty() {
        let expr = format!("${}", validate_signal(&p.title_signal));
        b.attr("data-text", &expr).gt();
    } else {
        b.gt().text(&p.title);
    }
    b.close("h2");

    if !p.subtitle_signal.is_empty() {
        let expr = format!("${}", validate_signal(&p.subtitle_signal));
        b.open("p")
            .attr("class", "fc-drawer-subtitle")
            .attr("data-text", &expr)
            .gt()
            .close("p");
    } else if !p.subtitle.is_empty() {
        b.open("p")
            .attr("class", "fc-drawer-subtitle")
            .gt()
            .text(&p.subtitle)
            .close("p");
    }

    b.close("div");

    if !extras.is_empty() {
        b.open("div")
            .attr("class", "flex shrink-0 items-center gap-2")
            .gt();
        b.push(extras);
        b.close("div");
    }

    b.close("div").close("header");

    b.open("div")
        .opt_attr("id", &p.body_id)
        .attr("class", "fc-drawer-body")
        .gt();
    b.push(slot);
    b.close("div");

    if !footer.is_empty() {
        b.open("div").attr("class", "fc-drawer-footer").gt();
        b.push(footer);
        b.close("div");
    }

    b.finish()
}

/// Props for [`form_dialog`] (`form-dialog.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormDialogProps {
    /// Required dialog `id`; derives `{id}-title`, `{id}-desc`, `{id}-form`, `{id}-error`, `{id}-discard`.
    #[serde(default)]
    pub id: String,
    /// Dialog heading text.
    #[serde(default)]
    pub title: String,
    /// Optional dialog description text.
    #[serde(default)]
    pub description: String,
    /// Dialog width (`"default"`, `"narrow"`, or `"wide"`).
    #[serde(default)]
    pub width: String,
    /// Form POST action URL (URL-checked).
    #[serde(default)]
    pub action: String,
    /// Label of the primary submit button.
    #[serde(default)]
    pub submit_label: String,
    /// Required camelCase Datastar signal prefix (creates `{signal}Dirty` and `{signal}Busy`).
    #[serde(default)]
    pub signal: String,
    /// Keeps Submit disabled until the form differs from its initial snapshot (edit forms).
    #[serde(default)]
    pub require_change: bool,
    /// Renders the dialog open and upgrades it to modal on insert via `data-init`.
    #[serde(default)]
    pub open: bool,
    /// Optional form-level error message rendered inside `{id}-error`.
    #[serde(default)]
    pub error: String,
    /// Hidden inputs submitted with the form.
    #[serde(default)]
    pub hidden: Vec<HiddenField>,
}

/// Returns the `id` of a form dialog's form-level error container (`{dialog_id}-error`).
#[must_use]
pub fn form_dialog_error_id(dialog_id: &str) -> String {
    format!("{}-error", validate_id(dialog_id))
}

/// Returns the `id` of a form dialog's `<form>` element (`{dialog_id}-form`).
#[must_use]
pub fn form_dialog_form_id(dialog_id: &str) -> String {
    format!("{}-form", validate_id(dialog_id))
}

/// Renders a form dialog's form-level error region (`form-dialog.md`, part `form-dialog-error`).
#[must_use]
pub fn form_dialog_error(ctx: &RenderCtx, dialog_id: &str, message: &str) -> Html {
    let error_id = form_dialog_error_id(dialog_id);
    let mut b = HtmlBuf::new();
    b.open("div").attr("id", &error_id).gt();
    if !message.is_empty() {
        b.open("div")
            .attr("class", ALERT_DESTRUCTIVE_CLASSES)
            .attr("role", "alert")
            .gt();
        b.push(&icon_named(ctx, "circle-x", ""));
        b.open("p")
            .attr("class", "col-start-2 font-medium tracking-tight")
            .gt()
            .text(message)
            .close("p");
        b.close("div");
    }
    b.close("div");
    b.finish()
}

/// Renders a create/edit form inside a modal [`dialog`] with dirty tracking, busy state,
/// and a discard-changes confirmation (`form-dialog.md`).
#[must_use]
pub fn form_dialog(ctx: &RenderCtx, p: &FormDialogProps, slot: &Html) -> Html {
    let id = validate_id(&p.id);
    let sig = validate_signal(&p.signal);
    let dirty = format!("${sig}Dirty");
    let busy = format!("${sig}Busy");
    let busy_name = format!("{sig}Busy");
    let form_id = form_dialog_form_id(id);
    let discard_id = format!("{id}-discard");
    let discard_title_id = format!("{id}-discard-title");
    let discard_desc_id = format!("{id}-discard-desc");
    let dismiss_expr = format!(
        "{dirty} ? document.getElementById('{discard_id}').showModal() : document.getElementById('{id}').close()"
    );

    let mut dialog_attrs = Attrs::new()
        .set("data-on:click", format!("evt.target === el && ({dismiss_expr})"))
        .set(
            "data-on:cancel",
            format!("{dirty} && (evt.preventDefault(), document.getElementById('{discard_id}').showModal())"),
        );
    if p.open {
        dialog_attrs = dialog_attrs
            .flag("open", true)
            .set("data-init", "el.removeAttribute('open'); el.showModal()");
    }

    let signals_expr = format!("{{{sig}Dirty: false, {sig}Busy: false}}");
    let init_expr = format!("el.dataset.snapshot = {SNAPSHOT_EXPR}");
    let dirty_expr = format!("{dirty} = {SNAPSHOT_EXPR} !== el.dataset.snapshot");
    let aria_busy_expr = format!("{busy} ? 'true' : 'false'");
    let discard_confirm_expr =
        format!("el.closest('dialog').close(); document.getElementById('{id}').close()");

    let mut body = HtmlBuf::new();
    body.open("form")
        .attr("id", &form_id)
        .attr("method", "post")
        .url_attr("action", &p.action)
        .attr("class", "flex flex-col gap-4")
        .attr("data-signals", &signals_expr)
        .attr("data-indicator", &busy_name)
        .attr("data-init", &init_expr)
        .attr("data-on:input", &dirty_expr)
        .attr("data-on:submit", SUBMIT_FORM)
        .attr("data-attr:aria-busy", &aria_busy_expr)
        .gt();
    body.push(&form_dialog_error(ctx, id, &p.error));
    for h in &p.hidden {
        body.open("input")
            .attr("type", "hidden")
            .attr("name", &h.name)
            .attr("value", &h.value)
            .spread_attrs(&h.attrs)
            .gt();
    }
    body.push(slot);
    body.close("form");

    body.open("dialog")
        .attr("id", &discard_id)
        .attr("data-preserve-attr", "open")
        .attr("role", "alertdialog")
        .attr("class", "fc-dialog w-[28rem] max-w-[calc(100vw-2rem)]")
        .attr("aria-labelledby", &discard_title_id)
        .attr("aria-describedby", &discard_desc_id)
        .attr("data-on:click", LIGHT_DISMISS)
        .gt();
    body.open("div")
        .attr("class", "fc-dialog-header")
        .gt()
        .open("span")
        .attr("id", &discard_title_id)
        .gt()
        .text(&ctx.t("kit.form_dialog.discard_title"))
        .close("span")
        .close("div");
    body.open("div")
        .attr(
            "class",
            "fc-dialog-body flex items-start gap-3 text-subtle-foreground",
        )
        .gt();
    body.push(&icon_named(
        ctx,
        "triangle-alert",
        "size-6 mt-0.5 shrink-0 text-red-600",
    ));
    body.open("p")
        .attr("id", &discard_desc_id)
        .gt()
        .text(&ctx.t("kit.form_dialog.discard_message"))
        .close("p");
    body.close("div");
    body.open("div").attr("class", "fc-dialog-footer").gt();
    body.open("button")
        .attr("type", "button")
        .attr("class", "fc-btn fc-btn-text")
        .bool_attr("autofocus", true)
        .attr("data-on:click", CLOSE_DIALOG)
        .gt()
        .text(&ctx.t("kit.form_dialog.keep_editing"))
        .close("button");
    body.open("button")
        .attr("type", "button")
        .attr("class", "fc-btn fc-btn-danger")
        .attr("data-on:click", &discard_confirm_expr)
        .gt()
        .text(&ctx.t("kit.form_dialog.discard"))
        .close("button");
    body.close("div");
    body.close("dialog");

    let submit_disabled_expr = if p.require_change {
        format!("{busy} || !{dirty}")
    } else {
        busy.clone()
    };

    let mut footer = HtmlBuf::new();
    footer
        .open("button")
        .attr("type", "button")
        .attr("class", &button_classes("ghost", "md"))
        .attr("data-attr:disabled", &busy)
        .attr("data-on:click", &dismiss_expr)
        .gt()
        .text(&ctx.t("kit.dialog.cancel"))
        .close("button");
    footer
        .open("button")
        .attr("type", "submit")
        .attr("form", &form_id)
        .attr("class", &button_classes("primary", "md"))
        .bool_attr("disabled", p.require_change)
        .attr("data-attr:disabled", &submit_disabled_expr)
        .gt()
        .text(&p.submit_label)
        .close("button");

    dialog(
        ctx,
        &DialogProps {
            id: p.id.clone(),
            title: p.title.clone(),
            description: p.description.clone(),
            mask: String::new(),
            width: p.width.clone(),
            persistent: true,
            closable: false,
            role: String::new(),
            attrs: dialog_attrs,
        },
        &body.finish(),
        &footer.finish(),
    )
}

/// Props for [`alert_dialog`] (`alert-dialog.md`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AlertDialogProps {
    /// Required element `id` on `<dialog>` (`{id}-title` and `{id}-desc` derive from it).
    #[serde(default)]
    pub id: String,
    /// Heading text.
    #[serde(default)]
    pub title: String,
    /// Body description text.
    #[serde(default)]
    pub message: String,
    /// Cancel button text (defaults to `kit.dialog.cancel`).
    #[serde(default)]
    pub cancel_label: String,
    /// Confirm button text (defaults to `kit.dialog.confirm`).
    #[serde(default)]
    pub confirm_label: String,
    /// Confirm button variant (`"destructive"` default or `"primary"`).
    #[serde(default)]
    pub confirm_variant: String,
    /// When non-empty, wraps the footer in `<form method="post" action>` with `hidden_fields`.
    #[serde(default)]
    pub action: String,
    /// Hidden fields rendered inside the `<form>` when `action` is non-empty.
    #[serde(default)]
    pub hidden_fields: Vec<HiddenField>,
    /// Extra CSS classes appended to the `<dialog>` overlay.
    #[serde(default)]
    pub class: String,
}

/// Renders a modal `role="alertdialog"` without light dismiss, with Cancel focused first
/// (`alert-dialog.md`).
#[must_use]
pub fn alert_dialog(ctx: &RenderCtx, p: &AlertDialogProps) -> Html {
    let id = validate_id(&p.id);
    let title_id = format!("{id}-title");
    let desc_id = format!("{id}-desc");
    let overlay_cls = cx(&[DIALOG_OVERLAY, &p.class]);

    let mut b = HtmlBuf::new();
    b.open("dialog")
        .attr("role", "alertdialog")
        .attr("id", id)
        .attr("data-preserve-attr", "open")
        .attr("aria-labelledby", &title_id)
        .attr("aria-describedby", &desc_id)
        .attr("class", &overlay_cls)
        .gt();

    b.open("div").attr("class", DIALOG_CONTENT).gt();
    b.open("div").attr("class", DIALOG_HEADER).gt();
    b.open("h2")
        .attr("id", &title_id)
        .attr("class", DIALOG_TITLE)
        .gt()
        .text(&p.title)
        .close("h2");
    b.open("p")
        .attr("id", &desc_id)
        .attr("class", DIALOG_DESCRIPTION)
        .gt()
        .text(&p.message)
        .close("p");
    b.close("div");

    if !p.action.is_empty() {
        b.open("form")
            .attr("method", "post")
            .url_attr("action", &p.action)
            .gt();
        for h in &p.hidden_fields {
            b.open("input")
                .attr("type", "hidden")
                .attr("name", &h.name)
                .attr("value", &h.value)
                .gt();
        }
        write_alert_dialog_footer(ctx, &mut b, p);
        b.close("form");
    } else {
        write_alert_dialog_footer(ctx, &mut b, p);
    }

    b.close("div").close("dialog");
    b.finish()
}

fn write_alert_dialog_footer(ctx: &RenderCtx, b: &mut HtmlBuf, p: &AlertDialogProps) {
    let confirm_variant = one_of(
        "alert dialog confirm variant",
        &p.confirm_variant,
        "destructive",
        &["destructive", "primary"],
    );
    let cancel_default = ctx.t("kit.dialog.cancel");
    let confirm_default = ctx.t("kit.dialog.confirm");
    let cancel_label = or_default(&p.cancel_label, &cancel_default);
    let confirm_label = or_default(&p.confirm_label, &confirm_default);

    b.open("div").attr("class", DIALOG_FOOTER).gt();
    b.open("button")
        .attr("class", &button_classes("ghost", "md"))
        .attr("type", "button")
        .bool_attr("autofocus", true)
        .attr("data-on:click", CLOSE_DIALOG)
        .gt()
        .text(cancel_label)
        .close("button");
    b.open("button")
        .attr("class", &button_classes(confirm_variant, "md"))
        .attr("type", "submit")
        .gt()
        .text(confirm_label)
        .close("button");
    b.close("div");
}
