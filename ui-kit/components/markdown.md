# Markdown

**Source:** new (Go platform port; the documentation pages)  
**Mechanism:** (a) server-rendered, sanitised HTML  

## Purpose

Markdown from a file or from user/app data, rendered on the server to safe HTML inside a `.fc-markdown` wrapper. Templates must not render Markdown any other way.

## Structure

```html
<div class="fc-markdown"><h1 id="user-content-title">Title</h1>
<p>Some <em>emphasis</em>, <strong>bold</strong>, <code>code</code> and a <a href="https://example.com/docs">link</a>.</p>
<h2 id="user-content-table">Table</h2>
<table>
<thead>
<tr>
<th>Name</th>
<th style="text-align:center">Tier</th>
</tr>
</thead>
<tbody>
<tr>
<td>ada</td>
<td style="text-align:center">ANCHOR</td>
</tr>
</tbody>
</table>
<pre><code class="language-json">{&#34;a&#34;: 1}
</code></pre>
<ul>
<li>one</li>
<li>two</li>
</ul>
</div>
```

## Rendering and policy

- Parser: CommonMark plus the GFM extensions (tables, strikethrough, task lists, autolinks); headings get ids from their text (`## Second factors` is `id="user-content-second-factors"`, see "Ids from the content") so a page can link to them.
- The output is passed through an allow-list sanitiser. Kept: the usual text, list, table, code, quote and image elements; `id` (on headings and, from raw HTML, on any kept element), `name` on `map`, `usemap` on `img` and `headers` on table cells, each changed as "Ids from the content" says; `language-*` classes on `code`; table-cell alignment; display-only task-list checkboxes. Links keep `http`, `https`, `mailto` and relative URLs.
- Removed (the element or attribute, not the text around it): `script`, `style`, `iframe`, `svg`, forms, `on*` attributes, `javascript:` and `data:` URLs, any other attribute or class.
- Raw HTML in the source is treated as untrusted: it goes through the same filter.
- A render failure shows the source in a `<pre>`.

## Ids from the content

Owner ruling 2026-12-18, GitHub's approach. Markdown from a user could otherwise carry the id of one of the page's own
elements (the flash stack `flash-stack`, a Datastar patch target, a dialog), and a live update, a `getElementById` or a
`#fragment` meant for the page would land on the user's element instead (DOM clobbering, UI spoofing). So nothing that
comes from the content names an id or a name the page can have:

1. **Every `id` in the output starts with `user-content-`.** This covers the generated heading ids (`# Setup` is
   `id="user-content-setup"`; a repeated heading is numbered on the id without the prefix, `setup-1`, `setup-2`, and
   then prefixed: `id="user-content-setup-1"`) and every `id` written in raw HTML that the policy keeps
   (`<div id="flash-stack">` is `<div id="user-content-flash-stack">`). The prefix is added always, once per rendering,
   even to an id that already starts with it (`user-content-x` becomes `user-content-user-content-x`): rendering the
   output of a rendering again is not a goal.
2. **Every `name` the policy keeps gets the same prefix** (the policy keeps `name` on `map` only:
   `<map name="plan">` is `<map name="user-content-plan">`).
3. **References to those ids follow them.** An in-page link, an `href` on `a` or `area` that is a fragment alone
   (`#x`), becomes `#user-content-x`; the fragment is prefixed as written, percent-encoding and all
   (`#caf%C3%A9` is `#user-content-caf%C3%A9`). A link with anything before the `#`
   (`https://example.com/guide#setup`, `/docs#setup`) is unchanged, and so is `#` alone. A `usemap` on `img` follows the
   same rule (`#plan` is `#user-content-plan`), and each id in a table cell's `headers` is prefixed
   (`headers="name tier"` is `headers="user-content-name user-content-tier"`).
4. **The prefix is applied after sanitising,** to the values of the attributes the sanitiser kept; an attribute it
   removed is not brought back, a value it refused is not given one, and the new value is escaped exactly as before.
   An implementation works on parsed markup (the sanitiser's tree or tokens), never on the HTML text with a pattern.
5. **The page's own links to the content use the prefixed ids.** A table of contents or any other anchor a framework
   component builds from the headings links to `#user-content-<id>` (none exists yet). A link to a heading from
   outside the document (another page, a mail) names the prefixed id too: nothing in the page maps `#setup` to
   `#user-content-setup`.

The page's own ids must never start with `user-content-`. Ids from the content can still repeat each other (a heading
`# Top` and a raw `<p id="top">`); that is the author's to avoid. Fixtures: `user-content-headings` (rules 1 and 3),
`user-content-raw-html` (rules 1, 2 and 3), `user-content-table-headers` (rule 3).

## Props

Fixtures, from the ui-kit root: `fixtures/markdown`.

| Prop | Type | Default | Notes |
|---|---|---|---|
| `source` | string | - | Markdown text |
| `class` | string | - | appended to `fc-markdown` |

## Accessibility

Headings keep their levels; the document author owns the outline. Tables scroll horizontally inside the wrapper at narrow widths.

## Notes for a template author

Fenced code is plain `<pre><code class="language-x">`; a code highlighter (`code-block.md`) or an island can enhance it. Ids from the content start with `user-content-` and cannot collide with the page's; two documents on one page can still repeat each other's ids, so render one document per page region.
