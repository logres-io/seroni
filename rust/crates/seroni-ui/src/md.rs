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
const VOID_TAGS: [&str; 5] = ["area", "br", "hr", "img", "input"];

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

const EXTRA_ALLOWED_TAGS: [&str; 18] = [
    "area", "map", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot",
    "th", "thead", "time", "tr", "u", "ul", "var",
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
                    let allowed = allowed.map(|val| prefix_user_content(&tag, &k, val));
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
        ("a" | "area", "href") => {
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
        // bluemonday's global id pattern (unanchored): the value holds at least one of
        // `[a-zA-Z0-9:\-_.]`. Every kept id is then prefixed (`prefix_user_content`).
        (_, "id") => {
            if value
                .bytes()
                .any(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_' | b'.'))
            {
                Some(Some(value.to_owned()))
            } else {
                None
            }
        }
        ("map", "name") => name_token(value, false),
        ("img", "usemap") => name_token(value, true),
        ("area", "alt") if is_paragraph(value) => Some(Some(value.to_owned())),
        ("area", "shape")
            if ["default", "circle", "rect", "poly"]
                .iter()
                .any(|s| value.eq_ignore_ascii_case(s)) =>
        {
            Some(Some(value.to_owned()))
        }
        ("area", "coords") if is_coords(value) => Some(Some(value.to_owned())),
        ("th" | "td", "headers")
            if !value.is_empty()
                && value.chars().all(|c| {
                    c.is_whitespace() || c.is_alphanumeric() || matches!(c, '_' | '-')
                }) =>
        {
            Some(Some(value.to_owned()))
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

/// The `user-content-` prefix (`markdown.md`, "Ids from the content"; owner ruling 2026-12-18).
const USER_CONTENT_PREFIX: &str = "user-content-";

/// Rules 1 to 3 of `server-rendered-ui.md` 11.1, on one kept attribute value. It runs once per
/// attribute in the sanitiser's own pass, after the allow-list accepted the value, so only kept
/// values are touched and nothing is prefixed twice. Heading ids are numbered before this.
fn prefix_user_content(tag: &str, attr: &str, value: String) -> String {
    match (tag, attr) {
        (_, "id" | "name") => format!("{USER_CONTENT_PREFIX}{value}"),
        ("a" | "area", "href") | ("img", "usemap") if value.len() > 1 && value.starts_with('#') => {
            format!("#{USER_CONTENT_PREFIX}{}", &value[1..])
        }
        ("td" | "th", "headers") => value
            .split_whitespace()
            .map(|id| format!("{USER_CONTENT_PREFIX}{id}"))
            .collect::<Vec<_>>()
            .join(" "),
        _ => value,
    }
}

/// `map name` (`^[\p{L}\p{N}_-]+$`) or, with `hash`, `img usemap` (`^#` + the same).
fn name_token(value: &str, hash: bool) -> Option<Option<String>> {
    let body = if hash {
        value.strip_prefix('#')?
    } else {
        value
    };
    if !body.is_empty()
        && body
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
    {
        Some(Some(value.to_owned()))
    } else {
        None
    }
}

/// bluemonday's paragraph pattern: letters, digits, space and `-_',[]!./\()`.
fn is_paragraph(v: &str) -> bool {
    v.chars()
        .all(|c| c.is_alphanumeric() || c.is_whitespace() || "-_',[]!./\\()".contains(c))
}

/// `^([0-9]+,)+[0-9]+$`.
fn is_coords(v: &str) -> bool {
    let parts: Vec<&str> = v.split(',').collect();
    parts.len() >= 2
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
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

#[cfg(test)]
mod tests {
    use super::render_markdown;

    fn render(src: &str) -> String {
        render_markdown(src).as_str().to_owned()
    }

    #[test]
    fn user_content_prefix() {
        let cases: [(&str, &str, &str); 15] = [
            (
                "rule 1: a heading's id",
                "# Setup\n",
                r#"<h1 id="user-content-setup">Setup</h1>"#,
            ),
            (
                "rule 1: a repeated heading is numbered before the prefix",
                "# Setup\n\n## Setup\n",
                r#"<h2 id="user-content-setup-1">Setup</h2>"#,
            ),
            (
                "rule 1: always prefixed, even when it starts with the prefix",
                "# user-content-x\n",
                r#"<h1 id="user-content-user-content-x">"#,
            ),
            (
                "rule 1: an id in raw HTML",
                r#"<p id="flash">x</p>"#,
                r#"<p id="user-content-flash">x</p>"#,
            ),
            (
                "rule 1: a raw id on a link",
                r#"<a id="top" href="/a">t</a>"#,
                r#"<a id="user-content-top" href="/a">t</a>"#,
            ),
            (
                "rule 2: a name the policy keeps",
                r#"<map name="m"></map>"#,
                r#"<map name="user-content-m">"#,
            ),
            (
                "rule 3: an in-page link",
                "[go](#setup)",
                r##"<a href="#user-content-setup">go</a>"##,
            ),
            (
                "rule 3: an absolute link with a fragment stays",
                "[go](https://example.com/page#setup)",
                r#"<a href="https://example.com/page#setup">go</a>"#,
            ),
            (
                "rule 3: a relative link with a fragment stays",
                "[go](/docs#setup)",
                r#"<a href="/docs#setup">go</a>"#,
            ),
            (
                "rule 3: an encoded fragment keeps its encoding",
                "[go](#caf%C3%A9)",
                r##"<a href="#user-content-caf%C3%A9">go</a>"##,
            ),
            (
                "rule 3: an area link",
                r##"<map name="m"><area href="#top" shape="rect" coords="1,2,3,4"></map>"##,
                r##"<area href="#user-content-top""##,
            ),
            (
                "rule 3: usemap",
                r##"<img src="/a.png" usemap="#m">"##,
                r##"usemap="#user-content-m""##,
            ),
            (
                "rule 3: a cell's headers",
                r#"<table><tr><td headers="a  b">1</td></tr></table>"#,
                r#"<td headers="user-content-a user-content-b">"#,
            ),
            (
                "rule 4: the value is escaped as before",
                r#"<span id="a&amp;b">z</span>"#,
                r#"<span id="user-content-a&amp;b">z</span>"#,
            ),
            (
                "rule 4: a refused id is not given one",
                r#"<p id="">x</p>"#,
                "<p>x</p>",
            ),
        ];
        for (name, src, want) in cases {
            let out = render(src);
            assert!(out.contains(want), "{name}: output lacks {want:?}:\n{out}");
        }
    }

    #[test]
    fn bare_hash_stays() {
        assert!(render("[go](#)").contains(r##"<a href="#">go</a>"##));
    }

    #[test]
    fn other_tags_are_left_alone() {
        let out =
            render("<input type=checkbox disabled checked> [x](/a) `c`\n\n| a |\n|:-:|\n| 1 |\n");
        assert!(!out.contains("user-content"), "{out}");
        assert!(out.contains(r#"<a href="/a">x</a>"#), "{out}");
        assert!(
            out.contains(r#"<th style="text-align:center">a</th>"#),
            "{out}"
        );
    }

    #[test]
    fn hostile_input_stays_refused() {
        let out = render(
            r#"<map name="a b" onclick="x()"><area href="javascript:alert(1)" shape="rect"></map><img src="/a.png" usemap="javascript:x"><td headers="a<b">"#,
        );
        assert!(
            !out.contains("javascript") && !out.contains("onclick"),
            "{out}"
        );
        assert!(!out.contains("usemap") && !out.contains("name="), "{out}");
    }
}
