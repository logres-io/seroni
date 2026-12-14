//! HTML5 fragment normalizer and line-diff helper for UI-kit fixture conformance
//! (`ui-kit/fixtures/README.md`, matching `go/ui/htmlnorm`).

use html5ever::tendril::TendrilSink;
use html5ever::{ParseOpts, QualName, local_name, ns, parse_document, parse_fragment};
use markup5ever_rcdom::{Handle, NodeData, RcDom};

use crate::html::escape_html;

/// Normalizes an HTML fragment (or full HTML document) into canonical indented line form:
/// - Parsed using the HTML5 fragment algorithm with the context element matching its first tag
///   (`tbody` for `<tr>`, `tr` for `<td>`/`<th>`, `table` for `<thead>`/`<tbody>`/`<tfoot>`/
///   `<caption>`/`<colgroup>`, `colgroup` for `<col>`, `select` for `<option>`/`<optgroup>`,
///   otherwise `body`).
/// - Comments are dropped.
/// - Element attributes are sorted by qualified name, values whitespace-collapsed & trimmed;
///   trailing `;` stripped on `style`.
/// - Text nodes have whitespace collapsed & trimmed; whitespace-only text nodes are dropped.
#[must_use]
pub fn normalize(fragment: &str) -> String {
    let trimmed = fragment.trim();
    let lower = trimmed.to_ascii_lowercase();
    let dom = if lower.starts_with("<!doctype") || lower.starts_with("<html") {
        parse_document(RcDom::default(), ParseOpts::default()).one(fragment)
    } else {
        let first = first_tag_name(fragment).unwrap_or("div");
        let ctx_name = context_for(first);
        parse_fragment(
            RcDom::default(),
            ParseOpts::default(),
            ctx_name,
            Vec::new(),
            false,
        )
        .one(fragment)
    };

    let mut out = String::new();
    let doc = &dom.document;
    // `parse_fragment` wraps results inside an implicit <html> root child of Document;
    // unwrap it when normalizing a fragment.
    if lower.starts_with("<!doctype") || lower.starts_with("<html") {
        write_node(&mut out, doc, 0);
    } else {
        for child in doc.children.borrow().iter() {
            if let NodeData::Element { name, .. } = &child.data
                && &*name.local == "html"
            {
                for grand in child.children.borrow().iter() {
                    write_node(&mut out, grand, 0);
                }
            } else {
                write_node(&mut out, child, 0);
            }
        }
    }
    out
}

fn context_for(tag: &str) -> QualName {
    let local = match tag.to_ascii_lowercase().as_str() {
        "tr" => local_name!("tbody"),
        "td" | "th" => local_name!("tr"),
        "thead" | "tbody" | "tfoot" | "caption" | "colgroup" => local_name!("table"),
        "col" => local_name!("colgroup"),
        "option" | "optgroup" => local_name!("select"),
        _ => local_name!("body"),
    };
    QualName::new(None, ns!(html), local)
}

fn first_tag_name(fragment: &str) -> Option<&str> {
    let mut s = fragment.trim_start();
    while let Some(rest) = s.strip_prefix("<!--") {
        let end = rest.find("-->")?;
        s = rest[end + 3..].trim_start();
    }
    let rest = s.strip_prefix('<')?;
    let end = rest
        .bytes()
        .position(|b| !b.is_ascii_alphanumeric())
        .unwrap_or(rest.len());
    if end == 0 || !rest.as_bytes()[0].is_ascii_alphabetic() {
        return None;
    }
    Some(&rest[..end])
}

fn collapse_ws(s: &str) -> String {
    let mut out = String::new();
    let mut in_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !out.is_empty() {
                in_ws = true;
            }
        } else {
            if in_ws {
                out.push(' ');
                in_ws = false;
            }
            out.push(ch);
        }
    }
    out
}

fn write_node(out: &mut String, handle: &Handle, depth: usize) {
    match &handle.data {
        NodeData::Document => {
            for child in handle.children.borrow().iter() {
                write_node(out, child, depth);
            }
        }
        NodeData::Doctype { name, .. } => {
            write_indent(out, depth);
            out.push_str("<!doctype ");
            out.push_str(&name.to_ascii_lowercase());
            out.push_str(">\n");
        }
        NodeData::Comment { .. } | NodeData::ProcessingInstruction { .. } => {}
        NodeData::Text { contents } => {
            let text = collapse_ws(&contents.borrow());
            if !text.is_empty() {
                write_indent(out, depth);
                out.push_str(&escape_html(&text));
                out.push('\n');
            }
        }
        NodeData::Element {
            name,
            attrs,
            template_contents,
            ..
        } => {
            let mut attr_list: Vec<(String, String)> = attrs
                .borrow()
                .iter()
                .map(|a| {
                    let qname = match &a.name.prefix {
                        Some(p) => format!("{p}:{}", a.name.local),
                        None => a.name.local.to_string(),
                    };
                    let mut val = collapse_ws(&a.value);
                    if a.name.prefix.is_none() && &*a.name.local == "style" {
                        val = val.trim_end_matches(';').trim().to_owned();
                    }
                    (qname, val)
                })
                .collect();
            attr_list.sort_by(|a, b| a.0.cmp(&b.0));

            write_indent(out, depth);
            out.push('<');
            out.push_str(&name.local);
            for (k, v) in attr_list {
                out.push(' ');
                out.push_str(&k);
                out.push('=');
                out.push_str(&format!("{v:?}"));
            }
            out.push_str(">\n");
            for child in handle.children.borrow().iter() {
                write_node(out, child, depth + 1);
            }
            if let Some(tpl) = template_contents.borrow().as_ref() {
                for child in tpl.children.borrow().iter() {
                    write_node(out, child, depth + 1);
                }
            }
            write_indent(out, depth);
            out.push_str("</");
            out.push_str(&name.local);
            out.push_str(">\n");
        }
    }
}

fn write_indent(out: &mut String, depth: usize) {
    for _ in 0..depth {
        out.push_str("  ");
    }
}

/// Computes a concise line diff (`-` want, `+` got), capped at 40 lines, for test failures.
#[must_use]
pub fn diff(want: &str, got: &str) -> String {
    let wl: Vec<&str> = want.trim_end_matches('\n').split('\n').collect();
    let gl: Vec<&str> = got.trim_end_matches('\n').split('\n').collect();
    let mut lcs = vec![vec![0_usize; gl.len() + 1]; wl.len() + 1];
    for i in (0..wl.len()).rev() {
        for j in (0..gl.len()).rev() {
            lcs[i][j] = if wl[i] == gl[j] {
                lcs[i + 1][j + 1] + 1
            } else {
                lcs[i + 1][j].max(lcs[i][j + 1])
            };
        }
    }
    let mut out = String::new();
    let mut shown = 0_usize;
    let mut i = 0;
    let mut j = 0;
    while i < wl.len() || j < gl.len() {
        if i < wl.len() && j < gl.len() && wl[i] == gl[j] {
            i += 1;
            j += 1;
        } else if j < gl.len() && (i == wl.len() || lcs[i][j + 1] >= lcs[i + 1][j]) {
            if shown < 40 {
                out.push_str("+ ");
                out.push_str(gl[j]);
                out.push('\n');
            }
            shown += 1;
            j += 1;
        } else {
            if shown < 40 {
                out.push_str("- ");
                out.push_str(wl[i]);
                out.push('\n');
            }
            shown += 1;
            i += 1;
        }
    }
    if shown > 40 {
        out.push_str(&format!("... {} more differing lines\n", shown - 40));
    }
    out
}
