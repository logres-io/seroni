//! Shared UI-kit fixture conformance (`ui-kit/fixtures/`), asset SHA-256 verification,
//! CSP, Datastar SSE, Markdown sanitization, and XSS sweep tests for `seroni-ui`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::panic::catch_unwind;
use std::path::Path;

use http::{HeaderMap, HeaderValue, Method, StatusCode};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use seroni_ui::assets::{
    Assets, CODE_EDITOR_SHA256, DATASTAR_SHA256, DIAGRAM_SHA256, MERMAID_SHA256, PUSH_SHA256,
    SPRITE_ALIAS_PATH,
};
use seroni_ui::ds::{
    PatchOptions, format_patch_elements, format_patch_signals, format_redirect, is_local_path,
};
use seroni_ui::html::{
    Attrs, BLOCKED_URL, Html, RenderCtx, check_url, validate_id, validate_signal,
};
use seroni_ui::htmlnorm::{diff, normalize};
use seroni_ui::kit::{
    appshell, button, code, codeeditor, diagram, display, form, forms, forms2, interactive, list,
    markdown, multiselect, overlay, password, permissiondenied, picklist, push, searchselect,
    secretref, surface, table, tablist, tabs, time,
};
use seroni_ui::kit::{calendar, chart, dateinput, longrun, navigate};
use seroni_ui::md::render_markdown;
use seroni_ui::views::{csp, csp_with_image_sources};
use sha2::{Digest, Sha256};

#[derive(Debug, Deserialize)]
struct FixtureDoc {
    #[serde(default)]
    props: Value,
    #[serde(default)]
    slots: BTreeMap<String, String>,
    #[expect(dead_code, reason = "informational field in fixture JSON")]
    #[serde(default)]
    source: String,
    #[expect(dead_code, reason = "informational field in fixture JSON")]
    #[serde(default)]
    notes: String,
}

struct Fixture {
    props: Value,
    slots: BTreeMap<String, String>,
    used: BTreeSet<String>,
}

impl Fixture {
    fn from_doc(doc: FixtureDoc) -> Self {
        let props = if doc.props.is_null() {
            Value::Object(serde_json::Map::new())
        } else {
            doc.props
        };
        Self {
            props,
            slots: doc.slots,
            used: BTreeSet::new(),
        }
    }

    fn decode<T: DeserializeOwned>(&self) -> Result<T, String> {
        serde_json::from_value(self.props.clone()).map_err(|e| format!("props: {e}"))
    }

    fn slot(&mut self, name: &str) -> Html {
        if let Some(s) = self.slots.get(name) {
            self.used.insert(name.to_owned());
            Html::raw(s.clone())
        } else {
            Html::empty()
        }
    }

    fn opt_slot(&mut self, name: &str) -> Option<Html> {
        if let Some(s) = self.slots.get(name) {
            self.used.insert(name.to_owned());
            Some(Html::raw(s.clone()))
        } else {
            None
        }
    }

    fn panels(&mut self, keys: &[String]) -> BTreeMap<String, Html> {
        let mut out = BTreeMap::new();
        for k in keys {
            if let Some(h) = self.opt_slot(k) {
                out.insert(k.clone(), h);
            }
        }
        out
    }

    fn assert_all_slots_used(&self, label: &str) {
        for name in self.slots.keys() {
            assert!(
                self.used.contains(name),
                "{label}: fixture supplied slot {name:?} that renderer did not consume"
            );
        }
    }
}

fn render_component(name: &str, ctx: &RenderCtx, f: &mut Fixture) -> Result<Html, String> {
    Ok(match name {
        // Button group
        "button" => {
            let p: button::ButtonProps = f.decode()?;
            let s = f.slot("default");
            button::button(ctx, &p, &s)
        }
        "legacy-button" => {
            let p: button::LegacyButtonProps = f.decode()?;
            let s = f.slot("default");
            button::legacy_button(ctx, &p, &s)
        }
        "icon-button" => {
            let p: button::IconButtonProps = f.decode()?;
            button::icon_button(ctx, &p)
        }
        // Group A: display, time, markdown, code, codeeditor, diagram
        "badge" => {
            let p: display::BadgeProps = f.decode()?;
            let s = f.slot("default");
            display::badge(ctx, &p, &s)
        }
        "tag" => {
            let p: display::TagProps = f.decode()?;
            display::tag(ctx, &p)
        }
        "alert" => {
            let p: display::AlertProps = f.decode()?;
            let s = f.slot("default");
            display::alert(ctx, &p, &s)
        }
        "flash-banner" => {
            let p: display::FlashBannerProps = f.decode()?;
            display::flash_banner(ctx, &p)
        }
        "flash-message" => {
            let p: display::FlashMessageProps = f.decode()?;
            display::flash_message(ctx, &p)
        }
        "flash-stack" => {
            let p: display::FlashStackProps = f.decode()?;
            let s = f.slot("default");
            display::flash_stack(ctx, &p, &s)
        }
        "spinner" => {
            let p: display::SpinnerProps = f.decode()?;
            display::spinner(ctx, &p)
        }
        "skeleton" => {
            let p: display::SkeletonProps = f.decode()?;
            display::skeleton(ctx, &p)
        }
        "breadcrumb" => {
            let p: display::BreadcrumbProps = f.decode()?;
            display::breadcrumb(ctx, &p)
        }
        "empty-state" => {
            let p: display::EmptyStateProps = f.decode()?;
            display::empty_state(ctx, &p)
        }
        "page-header" => {
            let p: display::PageHeaderProps = f.decode()?;
            let actions = f.slot("actions");
            display::page_header(ctx, &p, &actions)
        }
        "detail-field" => {
            let p: display::DetailFieldProps = f.decode()?;
            let s = f.slot("default");
            display::detail_field(ctx, &p, &s)
        }
        "avatar" => {
            let p: display::AvatarProps = f.decode()?;
            display::avatar(ctx, &p)
        }
        "kbd" => {
            let p: display::KbdProps = f.decode()?;
            display::kbd(ctx, &p)
        }
        "progress" => {
            let p: display::ProgressProps = f.decode()?;
            display::progress(ctx, &p)
        }
        "separator" => {
            let p: display::SeparatorProps = f.decode()?;
            display::separator(ctx, &p)
        }
        "local-time" => {
            let p: time::LocalTimeProps = f.decode()?;
            time::local_time(ctx, &p)
        }
        "local-number" => {
            let p: time::LocalNumberProps = f.decode()?;
            time::local_number(ctx, &p)
        }
        "local-money" => {
            let p: time::LocalMoneyProps = f.decode()?;
            time::local_money(ctx, &p)
        }
        "local-quantity" => {
            let p: time::LocalQuantityProps = f.decode()?;
            time::local_quantity(ctx, &p)
        }
        "markdown" => {
            let p: markdown::MarkdownProps = f.decode()?;
            markdown::markdown(ctx, &p)
        }
        "code-chips" => {
            let p: code::CodeChipsProps = f.decode()?;
            code::code_chips(ctx, &p)
        }
        "code-block" => {
            let p: code::CodeBlockProps = f.decode()?;
            let s = f.slot("default");
            code::code_block(ctx, &p, &s)
        }
        "json-block" => {
            let p: code::JsonBlockProps = f.decode()?;
            code::json_block(ctx, &p)
        }
        "code-editor" => {
            let p: codeeditor::CodeEditorProps = f.decode()?;
            codeeditor::code_editor(ctx, &p)
        }
        "diagram" => {
            let p: diagram::DiagramProps = f.decode()?;
            let s = f.slot("default");
            diagram::diagram(ctx, &p, &s)
        }
        // Group B: forms & inputs
        "input" => {
            let p: forms::InputProps = f.decode()?;
            forms::input(ctx, &p)
        }
        "textarea" => {
            let p: forms::TextareaProps = f.decode()?;
            forms::textarea(ctx, &p)
        }
        "select" => {
            let p: forms::SelectProps = f.decode()?;
            forms::select(ctx, &p)
        }
        "checkbox" => {
            let p: forms::CheckboxProps = f.decode()?;
            forms::checkbox(ctx, &p)
        }
        "switch" => {
            let p: forms::SwitchProps = f.decode()?;
            forms::switch(ctx, &p)
        }
        "label" => {
            let p: forms::LabelProps = f.decode()?;
            let s = f.slot("default");
            forms::label(ctx, &p, &s)
        }
        "field" => {
            let p: forms::FieldProps = f.decode()?;
            let s = f.slot("default");
            forms::field(ctx, &p, &s)
        }
        "field-group" => {
            let p: forms::FieldGroupProps = f.decode()?;
            let s = f.slot("default");
            forms::field_group(ctx, &p, &s)
        }
        "form-field" => {
            let p: forms::FormFieldProps = f.decode()?;
            let s = f.slot("default");
            forms::form_field(ctx, &p, &s)
        }
        "form-section" => {
            let p: form::FormSectionProps = f.decode()?;
            let actions = f.opt_slot("actions");
            let s = f.slot("default");
            form::form_section(ctx, &p, actions.as_ref(), &s)
        }
        "autocomplete" => {
            let p: form::AutocompleteProps = f.decode()?;
            form::autocomplete(ctx, &p)
        }
        "autocomplete-options" => {
            let p: form::AutocompleteOptionsProps = f.decode()?;
            form::autocomplete_options(ctx, &p)
        }
        "date-range" => {
            let p: form::DateRangeProps = f.decode()?;
            form::date_range(ctx, &p)
        }
        "radio-group" => {
            let p: forms2::RadioGroupProps = f.decode()?;
            forms2::radio_group(ctx, &p)
        }
        "dirty-form" => {
            let p: forms2::DirtyFormProps = f.decode()?;
            let s = f.slot("default");
            forms2::dirty_form(ctx, &p, &s)
        }
        "password-input" => {
            let p: password::PasswordInputProps = f.decode()?;
            password::password_input(ctx, &p)
        }
        "secret-ref-input" => {
            let p: secretref::SecretRefInputProps = f.decode()?;
            secretref::secret_ref_input(ctx, &p)
        }
        "multi-select" => {
            let p: multiselect::MultiSelectProps = f.decode()?;
            multiselect::multi_select(ctx, &p)
        }
        "pick-list" => {
            let p: picklist::PickListProps = f.decode()?;
            picklist::pick_list(ctx, &p)
        }
        "search-select" => {
            let p: searchselect::SearchSelectProps = f.decode()?;
            searchselect::search_select(ctx, &p)
        }
        // Group C: tables, lists, tabs, interactive, surfaces
        "table" => {
            let p: table::TableProps = f.decode()?;
            let s = f.slot("default");
            table::table(ctx, &p, &s)
        }
        "table-row" => {
            let p: table::TrProps = f.decode()?;
            let s = f.slot("default");
            table::tr(ctx, &p, &s)
        }
        "table-head" => {
            let p: table::ThProps = f.decode()?;
            let s = f.slot("default");
            table::th(ctx, &p, &s)
        }
        "table-cell" => {
            let p: table::TdProps = f.decode()?;
            let s = f.slot("default");
            table::td(ctx, &p, &s)
        }
        "data-table" => {
            let p: table::DataTableProps = f.decode()?;
            let s = f.slot("default");
            table::data_table(ctx, &p, &s)
        }
        "sortable-header" => {
            let p: table::SortableHeaderProps = f.decode()?;
            table::sortable_header(ctx, &p)
        }
        "empty-row" => {
            let p: table::EmptyRowProps = f.decode()?;
            table::empty_row(ctx, &p)
        }
        "row-actions" => {
            let p: table::RowActionsProps = f.decode()?;
            table::row_actions(ctx, &p)
        }
        "table-toolbar-state" => {
            let p: table::TableToolbarStateProps = f.decode()?;
            table::table_toolbar_state(ctx, &p)
        }
        "search-input" => {
            let p: list::SearchInputProps = f.decode()?;
            list::search_input(ctx, &p)
        }
        "filter-select" => {
            let p: list::FilterSelectProps = f.decode()?;
            list::filter_select(ctx, &p)
        }
        "table-toolbar" => {
            let p: list::TableToolbarProps = f.decode()?;
            let filters = f.slot("filters");
            let actions = f.slot("actions");
            list::table_toolbar(ctx, &p, &filters, &actions)
        }
        "pagination" => {
            let p: list::PaginationProps = f.decode()?;
            list::pagination(ctx, &p)
        }
        "cursor-pager" => {
            let p: list::CursorPagerProps = f.decode()?;
            list::cursor_pager(ctx, &p)
        }
        "paginator" => {
            let p: list::PaginatorProps = f.decode()?;
            list::paginator(ctx, &p)
        }
        "tabs" => {
            let p: tabs::TabsProps = f.decode()?;
            let keys: Vec<String> = p.tabs.iter().map(|t| t.value.clone()).collect();
            let panels = f.panels(&keys);
            tabs::tabs(ctx, &p, &panels)
        }
        "tab-list" => {
            let p: tablist::TabListProps = f.decode()?;
            let keys: Vec<String> = p.tabs.iter().map(|t| t.value.clone()).collect();
            let panels = f.panels(&keys);
            tablist::tab_list(ctx, &p, &panels)
        }
        "toggle-group" => {
            let p: interactive::ToggleGroupProps = f.decode()?;
            interactive::toggle_group(ctx, &p)
        }
        "accordion" => {
            let p: interactive::AccordionProps = f.decode()?;
            let keys: Vec<String> = p.items.iter().map(|i| i.value.clone()).collect();
            let panels = f.panels(&keys);
            interactive::accordion(ctx, &p, &panels)
        }
        "card" => {
            let p: surface::CardProps = f.decode()?;
            let s = f.slot("default");
            let footer = f.slot("footer");
            surface::card(ctx, &p, &s, &footer)
        }
        "tooltip" => {
            let p: surface::TooltipProps = f.decode()?;
            let trigger = f.slot("trigger");
            surface::tooltip(ctx, &p, &trigger)
        }
        "hover-card" => {
            let p: surface::HoverCardProps = f.decode()?;
            let trigger = f.slot("trigger");
            let s = f.slot("default");
            surface::hover_card(ctx, &p, &trigger, &s)
        }
        "dropdown-menu" => {
            let p: surface::DropdownMenuProps = f.decode()?;
            let trigger = f.slot("trigger");
            let items = f.slot("items");
            surface::dropdown_menu(ctx, &p, &trigger, &items)
        }
        // Group D: overlays, permission-denied, app shell
        "dialog" => {
            let p: overlay::DialogProps = f.decode()?;
            let s = f.slot("default");
            let footer = f.slot("footer");
            overlay::dialog(ctx, &p, &s, &footer)
        }
        "sheet" => {
            let p: overlay::SheetProps = f.decode()?;
            let s = f.slot("default");
            let footer = f.slot("footer");
            overlay::sheet(ctx, &p, &s, &footer)
        }
        "drawer" => {
            let p: overlay::DrawerProps = f.decode()?;
            let s = f.slot("default");
            let extras = f.slot("extras");
            let footer = f.slot("footer");
            overlay::drawer(ctx, &p, &s, &extras, &footer)
        }
        "drawer-content" => {
            let p: overlay::DrawerProps = f.decode()?;
            let s = f.slot("default");
            let extras = f.slot("extras");
            let footer = f.slot("footer");
            overlay::drawer_content(ctx, &p, &s, &extras, &footer)
        }
        "confirm-dialog" => {
            let p: overlay::ConfirmDialogProps = f.decode()?;
            overlay::confirm_dialog(ctx, &p)
        }
        "form-dialog" => {
            let p: overlay::FormDialogProps = f.decode()?;
            let s = f.slot("default");
            overlay::form_dialog(ctx, &p, &s)
        }
        "alert-dialog" => {
            let p: overlay::AlertDialogProps = f.decode()?;
            overlay::alert_dialog(ctx, &p)
        }
        "permission-denied-dialog" => {
            let p: permissiondenied::PermissionDeniedDialogProps = f.decode()?;
            permissiondenied::permission_denied_dialog(ctx, &p)
        }
        "app-sidebar" => {
            let p: appshell::AppSidebarProps = f.decode()?;
            appshell::app_sidebar(ctx, &p)
        }
        "user-menu" => {
            let p: appshell::UserMenuProps = f.decode()?;
            appshell::user_menu(ctx, &p)
        }
        "nav-flyouts" => {
            let p: appshell::AppShellProps = f.decode()?;
            appshell::nav_flyouts(ctx, &p)
        }
        // Gateway mode (`long-run-push`) is the same renderer: the four gateway props are props.
        "long-run" | "long-run-push" => {
            let p: longrun::LongRunProps = f.decode()?;
            longrun::long_run(ctx, &p)
        }
        "push-listener" => {
            let p: push::PushListenerProps = f.decode()?;
            push::push_listener(&p)
        }
        "app-shell" => {
            let p: appshell::AppShellProps = f.decode()?;
            let s = f.slot("default");
            appshell::app_shell(ctx, &p, &s)
        }
        // Added 2026-12-03: native inputs, navigation, calendar, charts
        "date-input" => {
            let p: dateinput::DateInputProps = f.decode()?;
            dateinput::date_input(ctx, &p)
        }
        "time-input" => {
            let p: dateinput::TimeInputProps = f.decode()?;
            dateinput::time_input(ctx, &p)
        }
        "number-input" => {
            let p: dateinput::NumberInputProps = f.decode()?;
            dateinput::number_input(ctx, &p)
        }
        "tag-input" => {
            let p: dateinput::TagInputProps = f.decode()?;
            dateinput::tag_input(ctx, &p)
        }
        "file-upload" => {
            let p: dateinput::FileUploadProps = f.decode()?;
            dateinput::file_upload(ctx, &p)
        }
        "stepper" => {
            let p: navigate::StepperProps = f.decode()?;
            navigate::stepper(ctx, &p)
        }
        "tree" => {
            let p: navigate::TreeProps = f.decode()?;
            navigate::tree(ctx, &p)
        }
        "context-menu" => {
            let p: navigate::ContextMenuProps = f.decode()?;
            navigate::context_menu(ctx, &p)
        }
        "context-region" => {
            let p: navigate::ContextRegionProps = f.decode()?;
            let s = f.slot("default");
            navigate::context_region(ctx, &p, &s)
        }
        "command-palette" => {
            let p: navigate::CommandPaletteProps = f.decode()?;
            navigate::command_palette(ctx, &p)
        }
        "timeline" => {
            let p: navigate::TimelineProps = f.decode()?;
            let keys: Vec<String> = p.items.iter().map(|i| i.value.clone()).collect();
            let bodies = f.panels(&keys);
            navigate::timeline(ctx, &p, &bodies)
        }
        "calendar" => {
            let p: calendar::CalendarProps = f.decode()?;
            calendar::calendar(ctx, &p)
        }
        "bar-chart" => {
            let p: chart::BarChartProps = f.decode()?;
            chart::bar_chart(ctx, &p)
        }
        "line-chart" => {
            let p: chart::LineChartProps = f.decode()?;
            chart::line_chart(ctx, &p)
        }
        "sparkline" => {
            let p: chart::SparklineProps = f.decode()?;
            chart::sparkline(ctx, &p)
        }
        other => return Err(format!("no renderer registered for component {other:?}")),
    })
}

const ALL_COMPONENTS: [&str; 102] = [
    "accordion",
    "alert",
    "alert-dialog",
    "app-shell",
    "app-sidebar",
    "autocomplete",
    "autocomplete-options",
    "avatar",
    "bar-chart",
    "badge",
    "breadcrumb",
    "button",
    "calendar",
    "card",
    "checkbox",
    "code-block",
    "code-chips",
    "code-editor",
    "command-palette",
    "confirm-dialog",
    "context-menu",
    "context-region",
    "cursor-pager",
    "data-table",
    "date-input",
    "date-range",
    "detail-field",
    "diagram",
    "dialog",
    "dirty-form",
    "drawer",
    "drawer-content",
    "dropdown-menu",
    "empty-row",
    "empty-state",
    "field",
    "field-group",
    "file-upload",
    "filter-select",
    "flash-banner",
    "flash-message",
    "flash-stack",
    "form-dialog",
    "form-field",
    "form-section",
    "hover-card",
    "icon-button",
    "input",
    "json-block",
    "kbd",
    "label",
    "legacy-button",
    "line-chart",
    "local-money",
    "local-number",
    "local-quantity",
    "local-time",
    "long-run",
    "long-run-push",
    "markdown",
    "multi-select",
    "nav-flyouts",
    "number-input",
    "page-header",
    "pagination",
    "paginator",
    "password-input",
    "permission-denied-dialog",
    "pick-list",
    "progress",
    "push-listener",
    "radio-group",
    "row-actions",
    "search-input",
    "search-select",
    "secret-ref-input",
    "select",
    "separator",
    "sheet",
    "skeleton",
    "sortable-header",
    "sparkline",
    "spinner",
    "stepper",
    "switch",
    "tab-list",
    "table",
    "table-cell",
    "table-head",
    "table-row",
    "table-toolbar",
    "table-toolbar-state",
    "tabs",
    "tag",
    "tag-input",
    "textarea",
    "time-input",
    "timeline",
    "toggle-group",
    "tooltip",
    "tree",
    "user-menu",
];

#[test]
fn ui_kit_fixtures_conformance() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui-kit/fixtures");
    let mut disk_dirs = BTreeSet::new();
    for entry in fs::read_dir(&dir).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            disk_dirs.insert(entry.file_name().to_string_lossy().into_owned());
        }
    }
    let expected_dirs: BTreeSet<String> = ALL_COMPONENTS.iter().map(|s| (*s).to_owned()).collect();
    assert_eq!(
        disk_dirs, expected_dirs,
        "ui-kit/fixtures directories must match registered renderers 1-to-1"
    );

    let ctx = RenderCtx::default();
    let mut failures = Vec::new();
    let mut total_cases = 0_usize;

    for comp in &disk_dirs {
        let comp_dir = dir.join(comp);
        let mut cases = Vec::new();
        for entry in fs::read_dir(&comp_dir).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(stem) = name.strip_suffix(".json") {
                cases.push(stem.to_owned());
            }
        }
        cases.sort();
        assert!(!cases.is_empty(), "{comp}: no fixture cases");

        for case in cases {
            total_cases += 1;
            let label = format!("{comp}/{case}");
            let json_bytes = fs::read(comp_dir.join(format!("{case}.json"))).unwrap();
            let golden_html = fs::read_to_string(comp_dir.join(format!("{case}.html"))).unwrap();
            let doc: FixtureDoc = serde_json::from_slice(&json_bytes)
                .unwrap_or_else(|e| panic!("{label}: invalid fixture JSON: {e}"));
            let mut fixture = Fixture::from_doc(doc);
            let rendered = match render_component(comp, &ctx, &mut fixture) {
                Ok(h) => h,
                Err(e) => {
                    failures.push(format!("{label}: {e}"));
                    continue;
                }
            };
            fixture.assert_all_slots_used(&label);
            let want = normalize(&golden_html);
            let got = normalize(rendered.as_str());
            if want != got {
                failures.push(format!("{label}:\n{}", diff(&want, &got)));
            }
        }
    }

    assert!(
        total_cases > 250,
        "expected >250 fixtures, got {total_cases}"
    );
    if !failures.is_empty() {
        panic!(
            "{} / {total_cases} ui-kit fixture(s) failed:\n\n{}",
            failures.len(),
            failures.join("\n---\n")
        );
    }
}

#[test]
fn assets_sha256_and_serving() {
    let assets = Assets::load();
    for (name, expected) in [
        ("datastar.js", DATASTAR_SHA256),
        ("mermaid.min.js", MERMAID_SHA256),
        ("fc-code-editor.js", CODE_EDITOR_SHA256),
        ("fc-diagram.js", DIAGRAM_SHA256),
        ("fc-push.js", PUSH_SHA256),
    ] {
        let bytes = assets.bytes(name).unwrap();
        let digest = hex::encode(Sha256::digest(bytes));
        assert_eq!(digest, expected, "sha256 mismatch for {name}");
    }
    assert!(assets.has_icon("x"));
    assert!(assets.has_icon("search"));

    let mut hdrs = HeaderMap::new();
    hdrs.insert("accept-encoding", HeaderValue::from_static("gzip"));
    // compression is off until switched on (contract section 12)
    let resp = assets.serve(&Method::GET, SPRITE_ALIAS_PATH, None, &hdrs);
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp.headers().get("content-encoding").is_none());
    let assets = Assets::load().with_compression(true);
    let resp = assets.serve(&Method::GET, SPRITE_ALIAS_PATH, None, &hdrs);
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("content-encoding").unwrap(), "gzip");
    let etag = resp.headers().get("etag").unwrap().clone();
    hdrs.insert("if-none-match", etag);
    let not_mod = assets.serve(&Method::GET, SPRITE_ALIAS_PATH, None, &hdrs);
    assert_eq!(not_mod.status(), StatusCode::NOT_MODIFIED);
}

#[test]
fn csp_markdown_datastar_and_xss_sweep() {
    let default_csp = csp(&[]).unwrap();
    assert!(default_csp.starts_with("default-src 'self'; script-src 'self' 'unsafe-eval';"));
    assert!(default_csp.contains("frame-ancestors 'none'"));

    let with_img =
        csp_with_image_sources(&["sha256-abcdef=="], &["https://Tile.OpenStreetMap.org"]).unwrap();
    assert!(with_img.contains("'sha256-abcdef=='"));
    assert!(with_img.contains("img-src 'self' data: https://tile.openstreetmap.org"));
    assert!(csp_with_image_sources(&[], &["http://insecure.example"]).is_err());
    assert!(csp_with_image_sources(&[], &["https://evil.com/path"]).is_err());

    let md = render_markdown(
        "# Hello\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1)) [ok](https://example.com)",
    );
    assert!(!md.as_str().contains("<script"));
    assert!(!md.as_str().contains("javascript:"));
    assert!(md.as_str().contains("https://example.com"));

    assert_eq!(check_url("javascript:alert(1)"), BLOCKED_URL);
    assert_eq!(check_url("  JaVaScRiPt:alert(1)"), BLOCKED_URL);
    assert_eq!(check_url("data:text/html,<script>"), BLOCKED_URL);
    assert_eq!(check_url("vbscript:msgbox(1)"), BLOCKED_URL);
    assert_eq!(check_url("https://example.com/a"), "https://example.com/a");
    assert_eq!(check_url("/orders/123"), "/orders/123");

    assert!(is_local_path("/orders"));
    assert!(!is_local_path("//evil.com"));
    assert!(!is_local_path("https://evil.com"));

    let frame = format_patch_elements("<div id=\"x\">hi</div>", &PatchOptions::default()).unwrap();
    assert!(
        frame.starts_with(
            "event: datastar-patch-elements\ndata: elements <div id=\"x\">hi</div>\n\n"
        )
    );
    let sig = format_patch_signals(&serde_json::json!({"a": 1}), &Default::default()).unwrap();
    assert!(sig.contains("event: datastar-patch-signals\ndata: signals {\"a\":1}\n\n"));
    assert!(format_redirect("//evil.com").is_err());
    assert!(
        format_redirect("/done")
            .unwrap()
            .contains("window.location.assign")
    );

    // Contract section 3 panics: invalid id, signal, on* attr, unknown variant
    assert!(catch_unwind(|| validate_id("bad id")).is_err());
    assert!(catch_unwind(|| validate_signal("bad-sig")).is_err());
    assert!(
        catch_unwind(|| {
            let ctx = RenderCtx::default();
            let p = button::ButtonProps {
                attrs: Attrs::new().set("onclick", "alert(1)"),
                ..Default::default()
            };
            button::button(&ctx, &p, &Html::text("x"))
        })
        .is_err()
    );
    assert!(
        catch_unwind(|| {
            let ctx = RenderCtx::default();
            let p = button::ButtonProps {
                variant: "nonexistent".to_owned(),
                ..Default::default()
            };
            button::button(&ctx, &p, &Html::text("x"))
        })
        .is_err()
    );
}
