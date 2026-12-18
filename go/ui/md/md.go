// Package md renders Markdown to sanitised HTML on the server (the docs
// pages, help text). goldmark parses with GFM (tables, strikethrough, task
// lists, autolinks); raw HTML in the source is parsed but dropped by the
// sanitiser, so the output is safe to embed whatever the input holds. Every
// id and name in the output then starts with UserContentPrefix, and in-page
// links follow, so the content cannot take an id of the page around it.
package md

import (
	"bytes"
	"regexp"
	"strings"

	"github.com/microcosm-cc/bluemonday"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	gmhtml "github.com/yuin/goldmark/renderer/html"
	"golang.org/x/net/html"
)

var (
	converter = goldmark.New(
		goldmark.WithExtensions(extension.GFM),
		goldmark.WithParserOptions(parser.WithAutoHeadingID()),
		// Raw HTML is left in as goldmark's default would escape it; the
		// sanitiser is the policy, so let it see (and strip) the tags.
		goldmark.WithRendererOptions(gmhtml.WithUnsafe()),
	)
	policy = newPolicy()
)

func newPolicy() *bluemonday.Policy {
	p := bluemonday.UGCPolicy()
	// Anchors for deep links into a page: headings carry the ids goldmark
	// derives from their text (prefixed afterwards, as every kept id is).
	p.AllowAttrs("id").Matching(regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]*$`)).OnElements("h1", "h2", "h3", "h4", "h5", "h6")
	// Fenced code: the language class goldmark emits (language-go).
	p.AllowAttrs("class").Matching(regexp.MustCompile(`^language-[A-Za-z0-9_+-]+$`)).OnElements("code")
	// GFM table alignment.
	p.AllowAttrs("style").Matching(regexp.MustCompile(`^text-align:\s?(left|right|center)$`)).OnElements("th", "td")
	// Task list checkboxes are display-only.
	p.AllowAttrs("type").Matching(regexp.MustCompile(`^checkbox$`)).OnElements("input")
	p.AllowAttrs("checked", "disabled").OnElements("input")
	// Links in rendered docs open as ordinary links; http(s), mailto and
	// relative URLs only (UGCPolicy's default), never javascript: or data:.
	p.RequireNoFollowOnLinks(false)
	p.AllowURLSchemes("http", "https", "mailto")
	return p
}

// UserContentPrefix starts every id and name in the output of HTML, and the
// fragment of every in-page link (markdown.md, "Ids from the content";
// server-rendered-ui.md section 11; owner ruling 2026-12-18). The page's own
// ids (the flash stack, a Datastar patch target, a dialog) never start with
// it, so Markdown from a user cannot carry an id that a live update or a
// getElementById meant for the page would find first.
const UserContentPrefix = "user-content-"

// HTML renders Markdown source to sanitised HTML.
func HTML(src string) (string, error) {
	var buf bytes.Buffer
	if err := converter.Convert([]byte(src), &buf); err != nil {
		return "", err
	}
	return prefixUserContent(policy.Sanitize(buf.String())), nil
}

// prefixUserContent applies the rules of markdown.md, "Ids from the content",
// to sanitised HTML. It reads the sanitiser's output with the same HTML
// tokenizer the sanitiser wrote it with, changes only the values of the
// attributes the policy kept, and writes every other byte as it was; a
// changed tag is written again as the sanitiser writes one, every value
// escaped.
func prefixUserContent(sanitised string) string {
	z := html.NewTokenizer(strings.NewReader(sanitised))
	var b strings.Builder
	b.Grow(len(sanitised) + len(sanitised)/8)
	for {
		switch z.Next() {
		case html.ErrorToken:
			// The only error reading a string is its end (io.EOF).
			return b.String()
		case html.StartTagToken, html.SelfClosingTagToken:
			raw := string(z.Raw())
			t := z.Token()
			if prefixAttrs(t.Data, t.Attr) {
				b.WriteString(t.String())
			} else {
				b.WriteString(raw)
			}
		case html.TextToken, html.EndTagToken, html.CommentToken, html.DoctypeToken:
			b.Write(z.Raw())
		}
	}
}

// prefixAttrs prefixes, in place, the attributes of one element that name or
// refer to an id, and reports whether it changed any.
func prefixAttrs(tag string, attrs []html.Attribute) bool {
	changed := false
	for i := range attrs {
		a := &attrs[i]
		if a.Namespace != "" {
			continue
		}
		switch {
		// Rules 1 and 2: every id and name is prefixed, once per rendering,
		// even one that already starts with the prefix.
		case a.Key == "id" || a.Key == "name":
			a.Val = UserContentPrefix + a.Val
			changed = true
		// Rule 3: a link to a fragment of this page follows the id. A link
		// with anything before the "#", and "#" alone, stay as they are.
		case (a.Key == "href" && (tag == "a" || tag == "area")) || (a.Key == "usemap" && tag == "img"):
			if len(a.Val) > 1 && a.Val[0] == '#' {
				a.Val = "#" + UserContentPrefix + a.Val[1:]
				changed = true
			}
		// Rule 3: a table cell's headers is a list of ids.
		case a.Key == "headers" && (tag == "td" || tag == "th"):
			ids := strings.Fields(a.Val)
			for j, id := range ids {
				ids[j] = UserContentPrefix + id
			}
			a.Val = strings.Join(ids, " ")
			changed = true
		}
	}
	return changed
}
