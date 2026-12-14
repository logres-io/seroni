//! Server-side GFM Markdown rendering and strict HTML5 allowlist sanitization
//! (`pulldown-cmark` + `html5ever`).
//!
//! Matches `go/ui/md`: parses GitHub Flavored Markdown (tables, strikethrough, task lists,
//! heading IDs) and runs a strict HTML5 DOM allowlist sanitizer (dropping `<script>`/`<style>`
//! subtrees, stripping `on*` and unknown attributes, filtering URL schemes to
//! `http`/`https`/`mailto`/relative, and unwrapping anchors with blocked/missing `href`).

use std::collections::HashMap;

use html5ever::tendril::TendrilSink;
use html5ever::{ParseOpts, QualName, local_name, ns, parse_fragment};
use markup5ever_rcdom::{Handle, NodeData, RcDom};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd, html};

use crate::html::{BLOCKED_URL, Html, check_url, write_escaped};

/// Elements whose entire subtrees (including text) are stripped.
const DROP_SUBTREE_TAGS: [&str; 9] = [
    "script", "style", "iframe", "object", "embed", "noscript", "template", "svg", "math",
];

/// Void HTML5 elements that have no closing tag.
const VOID_TAGS: [&str; 4] = ["br", "hr", "img", "input"];

/// Allowed HTML5 tags for sanitized Markdown output (equivalent to bluemonday UGC + GFM).
const ALLOWED_TAGS: [&str; 40] = [
    "a",
    "abbr",
    "b",
    "blockquote",
    "br",
    "caption",
    "cite",
    "code",
    "col",
    "colgroup",
    "dd",
    "del",
    "details",
    "dfn",
    "div",
    "dl",
    "dt",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "input",
    "ins",
    "kbd",
    "li",
    "mark",
    "ol",
    "p",
    "pre",
    "q",
    "s",
    "samp",
    "section",
    "small",
];

const EXTRA_ALLOWED_TAGS: [&str; 16] = [
    "span", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead",
    "time", "tr", "u", "ul", "var",
];

/// Renders Markdown source `src` to sanitized HTML safe for embedding in pages.
#[must_use]
pub fn render_markdown(src: &str) -> Html {
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);

    let events: Vec<Event<'_>> = Parser::new_ext(src, opts).collect();
    let with_ids = attach_heading_ids(events);

    let mut raw_html = String::new();
    html::push_html(&mut raw_html, with_ids.into_iter());

    let sanitized = sanitize_html(&raw_html);
    Html::raw(sanitized)
}

fn sanitize_html(raw: &str) -> String {
    let ctx = QualName::new(None, ns!(html), local_name!("body"));
    let dom = parse_fragment(
        RcDom::default(),
        ParseOpts::default(),
        ctx,
        Vec::new(),
        false,
    )
    .one(raw);

    let mut out = String::with_capacity(raw.len());
    for child in dom.document.children.borrow().iter() {
        if let NodeData::Element { name, .. } = &child.data
            && &*name.local == "html"
        {
            for grand in child.children.borrow().iter() {
                emit_sanitized(&mut out, grand);
            }
        } else {
            emit_sanitized(&mut out, child);
        }
    }
    out
}

fn emit_sanitized(out: &mut String, handle: &Handle) {
    match &handle.data {
        NodeData::Document => {
            for child in handle.children.borrow().iter() {
                emit_sanitized(out, child);
            }
        }
        NodeData::Doctype { .. }
        | NodeData::Comment { .. }
        | NodeData::ProcessingInstruction { .. } => {}
        NodeData::Text { contents } => {
            write_escaped(out, &contents.borrow());
        }
        NodeData::Element { name, attrs, .. } => {
            let tag = str::to_ascii_lowercase(&name.local);
            if DROP_SUBTREE_TAGS.contains(&tag.as_str()) {
                return;
            }
            if !is_allowed_tag(&tag) {
                for child in handle.children.borrow().iter() {
                    emit_sanitized(out, child);
                }
                return;
            }

            let mut kept_attrs: Vec<(String, Option<String>)> = Vec::new();
            let mut has_valid_href = false;
            let mut has_checkbox_type = false;

            for attr in attrs.borrow().iter() {
                if attr.name.prefix.is_some() {
                    continue;
                }
                let k = str::to_ascii_lowercase(&attr.name.local);
                let v = attr.value.to_string();
                if let Some(allowed) = filter_attr(&tag, &k, &v) {
                    if tag == "a" && k == "href" {
                        has_valid_href = true;
                    }
                    if tag == "input" && k == "type" && allowed.as_deref() == Some("checkbox") {
                        has_checkbox_type = true;
                    }
                    kept_attrs.push((k, allowed));
                }
            }

            // Unwrap anchors that had no valid href (e.g. javascript: stripped).
            if tag == "a" && !has_valid_href {
                for child in handle.children.borrow().iter() {
                    emit_sanitized(out, child);
                }
                return;
            }

            // Only allow task-list checkbox <input> elements.
            if tag == "input" && !has_checkbox_type {
                return;
            }

            out.push('<');
            out.push_str(&tag);
            for (k, val) in kept_attrs {
                out.push(' ');
                out.push_str(&k);
                if let Some(v) = val {
                    out.push_str("=\"");
                    write_escaped(out, &v);
                    out.push('"');
                }
            }
            out.push('>');

            if !VOID_TAGS.contains(&tag.as_str()) {
                for child in handle.children.borrow().iter() {
                    emit_sanitized(out, child);
                }
                out.push_str("</");
                out.push_str(&tag);
                out.push('>');
            }
        }
    }
}

fn is_allowed_tag(tag: &str) -> bool {
    ALLOWED_TAGS.contains(&tag) || EXTRA_ALLOWED_TAGS.contains(&tag)
}

fn filter_attr(tag: &str, attr: &str, value: &str) -> Option<Option<String>> {
    match (tag, attr) {
        ("a", "href") => {
            if is_allowed_link_url(value) {
                Some(Some(value.to_owned()))
            } else {
                None
            }
        }
        ("a" | "abbr" | "dfn" | "img", "title") => Some(Some(value.to_owned())),
        ("img", "src") => {
            if is_allowed_img_url(value) {
                Some(Some(value.to_owned()))
            } else {
                None
            }
        }
        ("img", "alt" | "width" | "height") => Some(Some(value.to_owned())),
        ("h1" | "h2" | "h3" | "h4" | "h5" | "h6", "id") => {
            if is_valid_heading_id(value) {
                Some(Some(value.to_owned()))
            } else {
                None
            }
        }
        ("code", "class") => {
            let rest = value.strip_prefix("language-")?;
            if !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'-'))
            {
                Some(Some(value.to_owned()))
            } else {
                None
            }
        }
        ("th" | "td", "style") => {
            let trimmed = value.trim().trim_end_matches(';').trim();
            if let Some(align) = trimmed.strip_prefix("text-align:") {
                let a = align.trim();
                if matches!(a, "left" | "right" | "center") {
                    return Some(Some(format!("text-align:{a}")));
                }
            }
            None
        }
        ("th" | "td", "colspan" | "rowspan" | "align") | ("ol", "start") | ("details", "open") => {
            Some(Some(value.to_owned()))
        }
        ("input", "type") if value.eq_ignore_ascii_case("checkbox") => {
            Some(Some("checkbox".to_owned()))
        }
        ("input", "checked" | "disabled") => Some(None),
        _ => None,
    }
}

fn is_allowed_link_url(u: &str) -> bool {
    check_url(u) != BLOCKED_URL
}

fn is_allowed_img_url(u: &str) -> bool {
    let checked = check_url(u);
    if checked == BLOCKED_URL {
        return false;
    }
    let lower = u.trim().to_ascii_lowercase();
    !lower.starts_with("mailto:") && !lower.starts_with("tel:")
}

fn is_valid_heading_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn attach_heading_ids<'a>(events: Vec<Event<'a>>) -> Vec<Event<'a>> {
    let mut out = Vec::with_capacity(events.len());
    let mut used: HashMap<String, usize> = HashMap::new();
    let mut i = 0;
    while i < events.len() {
        if let Event::Start(Tag::Heading {
            level,
            id: None,
            classes,
            attrs,
        }) = &events[i]
        {
            let mut text = String::new();
            let mut j = i + 1;
            while j < events.len() {
                #[expect(
                    clippy::wildcard_enum_match_arm,
                    reason = "foreign pulldown-cmark Event enum"
                )]
                match &events[j] {
                    Event::End(TagEnd::Heading(_)) => break,
                    Event::Text(t) | Event::Code(t) => text.push_str(t),
                    _ => {}
                }
                j += 1;
            }
            let base = slugify(&text);
            let id = if base.is_empty() {
                None
            } else {
                let count = used.entry(base.clone()).or_insert(0);
                let final_id = if *count == 0 {
                    base
                } else {
                    format!("{base}-{count}")
                };
                *count += 1;
                Some(final_id.into())
            };
            out.push(Event::Start(Tag::Heading {
                level: *level,
                id,
                classes: classes.clone(),
                attrs: attrs.clone(),
            }));
            i += 1;
            continue;
        }
        out.push(events[i].clone());
        i += 1;
    }
    out
}

fn slugify(text: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace()) && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.chars().next().is_some_and(|c| !c.is_ascii_alphabetic()) {
        out.insert_str(0, "h-");
    }
    out
}
