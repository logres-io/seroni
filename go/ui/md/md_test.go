package md

import (
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"golang.org/x/net/html"
)

func render(t *testing.T, src string) string {
	t.Helper()
	out, err := HTML(src)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestHTMLSanitises(t *testing.T) {
	cases := map[string]struct {
		src  string
		gone []string
	}{
		"script tag":        {"<script>alert(1)</script>hello", []string{"<script", "alert(1)"}},
		"javascript url":    {"[x](javascript:alert(1))", []string{"javascript:"}},
		"javascript upper":  {"[x](JaVaScRiPt:alert(1))", []string{"avascript"}},
		"data url link":     {"[x](data:text/html;base64,PHNjcmlwdD4=)", []string{"data:"}},
		"on attribute":      {`<a href="/x" onclick="alert(1)">x</a>`, []string{"onclick"}},
		"img onerror":       {`<img src=x onerror=alert(1)>`, []string{"onerror"}},
		"raw html iframe":   {`<iframe src="https://evil.example"></iframe>`, []string{"<iframe"}},
		"style tag":         {`<style>body{display:none}</style>`, []string{"<style"}},
		"svg onload":        {`<svg onload=alert(1)></svg>`, []string{"onload", "<svg"}},
		"form":              {`<form action="/x"><input name=a></form>`, []string{"<form"}},
		"id attr on para":   {`<p id="x" onmouseover="a()">t</p>`, []string{"onmouseover"}},
		"autolink js":       {"<javascript:alert(1)>", []string{"href=\"javascript"}},
		"code class inject": {"<code class=\"x\" onmouseover=\"a()\">c</code>", []string{"onmouseover"}},
		// Datastar evaluates these on any node added to a page (data-init runs
		// on insert), so a doc page must never carry one through.
		"datastar data-init":    {`<div data-init="alert(1)">x</div>`, []string{"data-init", "alert(1)"}},
		"datastar data-on":      {`<span data-on:click="alert(1)">x</span>`, []string{"data-on", "alert(1)"}},
		"datastar data-signals": {`<p data-signals='{"x":1}' data-effect="alert(1)">x</p>`, []string{"data-signals", "data-effect", "alert(1)"}},
		"datastar in a link":    {`<a href="/x" data-init="alert(1)">x</a>`, []string{"data-init"}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			out := strings.ToLower(render(t, c.src))
			for _, g := range c.gone {
				if strings.Contains(out, strings.ToLower(g)) {
					t.Errorf("output still contains %q:\n%s", g, out)
				}
			}
		})
	}
}

func TestHTMLKeepsStructure(t *testing.T) {
	out := render(t, "# Title\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n```go\nfmt.Println(\"x\")\n```\n\n[ok](https://example.com) and `inline`\n\n- [x] done\n")
	for _, want := range []string{
		`<h1 id="user-content-title">Title</h1>`,
		"<table>",
		`<th style="text-align:center">b</th>`,
		`<code class="language-go">`,
		`href="https://example.com"`,
		"<code>inline</code>",
		`type="checkbox"`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q:\n%s", want, out)
		}
	}
}

func TestLinksKeepOnlyTheAllowedSchemes(t *testing.T) {
	out := render(t, "[a](https://example.com) [b](http://example.com) [c](mailto:a@b.c) [d](/relative) [e](ftp://example.com) [f](tel:123)")
	for _, want := range []string{`href="https://example.com"`, `href="http://example.com"`, `href="mailto:a@b.c"`, `href="/relative"`} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q:\n%s", want, out)
		}
	}
	for _, gone := range []string{"ftp:", "tel:"} {
		if strings.Contains(out, gone) {
			t.Errorf("output keeps %q:\n%s", gone, out)
		}
	}
}

var headingLine = regexp.MustCompile(`(?m)^#{1,6} `)

// Real documents render without losing tables, code fences or headings with ids.
func TestDocuments(t *testing.T) {
	files, err := filepath.Glob("testdata/*.md")
	if err != nil || len(files) < 2 {
		t.Fatalf("testdata documents: %v, %d found", err, len(files))
	}
	for _, f := range files {
		t.Run(filepath.Base(f), func(t *testing.T) {
			raw, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			src := string(raw)
			out := render(t, src)

			check := func(what string, got, want int) {
				t.Helper()
				if got != want {
					t.Errorf("%s: got %d, want %d\n%s", what, got, want, out)
				}
			}
			check("heading count", strings.Count(out, "<h")-strings.Count(out, "<hr"), strings.Count(inFences(src, headingLine), "\n#"))
			check("every heading has a prefixed id", len(regexp.MustCompile(`<h[1-6] id="user-content-`).FindAllString(out, -1)), strings.Count(out, "<h")-strings.Count(out, "<hr"))
			checkUserContent(t, out, true)
			check("tables", strings.Count(out, "<table>"), countTables(src))
			check("code fences", strings.Count(out, "<pre>"), countFences(src))
			if strings.Contains(out, "<script") {
				t.Error("script element in the output")
			}
		})
	}
}

// inFences returns the lines of src outside fenced code that match re, each
// prefixed with "\n#" so the caller can count them.
func inFences(src string, re *regexp.Regexp) string {
	var b strings.Builder
	in := false
	for line := range strings.SplitSeq(src, "\n") {
		if strings.HasPrefix(line, "```") {
			in = !in
			continue
		}
		if !in && re.MatchString(line) {
			b.WriteString("\n#")
		}
	}
	return b.String()
}

var tableSep = regexp.MustCompile(`^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$`)

func countTables(src string) int {
	n, in := 0, false
	for line := range strings.SplitSeq(src, "\n") {
		if strings.HasPrefix(line, "```") {
			in = !in
		}
		if !in && strings.Contains(line, "|") && tableSep.MatchString(strings.TrimSpace(line)) {
			n++
		}
	}
	return n
}

// countFences counts opening fence lines (a fence may be indented).
func countFences(src string) int {
	n, in := 0, false
	for line := range strings.SplitSeq(src, "\n") {
		if strings.HasPrefix(strings.TrimLeft(line, " "), "```") {
			if !in {
				n++
			}
			in = !in
		}
	}
	return n
}

// The rules of markdown.md, "Ids from the content" (owner ruling 2026-12-18).
func TestUserContentPrefix(t *testing.T) {
	cases := map[string]struct{ src, want string }{
		"rule 1: a heading's id": {
			"# Setup\n", `<h1 id="user-content-setup">Setup</h1>`,
		},
		"rule 1: a repeated heading is numbered before the prefix": {
			"# Setup\n\n## Setup\n", `<h2 id="user-content-setup-1">Setup</h2>`,
		},
		"rule 1: always prefixed, even when it starts with the prefix": {
			"# user-content-x\n", `<h1 id="user-content-user-content-x">`,
		},
		"rule 1: an id in raw HTML": {
			`<p id="flash">x</p>`, `<p id="user-content-flash">x</p>`,
		},
		"rule 1: a raw id on a link": {
			`<a id="top" href="/a">t</a>`, `<a id="user-content-top" href="/a">t</a>`,
		},
		"rule 2: a name the policy keeps": {
			`<map name="m"></map>`, `<map name="user-content-m">`,
		},
		"rule 3: an in-page link": {
			"[go](#setup)", `<a href="#user-content-setup">go</a>`,
		},
		"rule 3: an absolute link with a fragment stays": {
			"[go](https://example.com/page#setup)", `<a href="https://example.com/page#setup">go</a>`,
		},
		"rule 3: a relative link with a fragment stays": {
			"[go](/docs#setup)", `<a href="/docs#setup">go</a>`,
		},
		"rule 3: an encoded fragment keeps its encoding": {
			"[go](#caf%C3%A9)", `<a href="#user-content-caf%C3%A9">go</a>`,
		},
		"rule 3: an area link": {
			`<map name="m"><area href="#top" shape="rect" coords="1,2,3,4"></map>`, `<area href="#user-content-top"`,
		},
		"rule 3: usemap": {
			`<img src="/a.png" usemap="#m">`, `usemap="#user-content-m"`,
		},
		"rule 3: a cell's headers": {
			`<table><tr><td headers="a  b">1</td></tr></table>`, `<td headers="user-content-a user-content-b">`,
		},
		"rule 4: the value is escaped as before": {
			`<span id="a&amp;b">z</span>`, `<span id="user-content-a&amp;b">z</span>`,
		},
		"rule 4: a refused id is not given one": {
			`<p id="">x</p>`, `<p>x</p>`,
		},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			out := render(t, c.src)
			if !strings.Contains(out, c.want) {
				t.Errorf("output lacks %q:\n%s", c.want, out)
			}
			checkUserContent(t, out, false)
		})
	}
}

// A tag the rules do not touch is written byte for byte as the sanitiser wrote it.
func TestUserContentPrefixLeavesOtherTagsAlone(t *testing.T) {
	src := "<input type=checkbox disabled checked> [x](/a) `c`\n\n| a |\n|:-:|\n| 1 |\n"
	var buf strings.Builder
	if err := converter.Convert([]byte(src), &buf); err != nil {
		t.Fatal(err)
	}
	sanitised := policy.Sanitize(buf.String())
	if got := prefixUserContent(sanitised); got != sanitised {
		t.Errorf("changed a tag with no id:\n%s\n%s", sanitised, got)
	}
}

// checkUserContent fails when any id or name in out lacks the prefix, or an
// in-page link or usemap points at a fragment without it, or (for a whole
// document) an in-page link points at an id the document does not have.
func checkUserContent(t *testing.T, out string, document bool) {
	t.Helper()
	ids := map[string]bool{}
	var fragments []string
	z := html.NewTokenizer(strings.NewReader(out))
	for tt := z.Next(); tt != html.ErrorToken; tt = z.Next() {
		if tt != html.StartTagToken && tt != html.SelfClosingTagToken {
			continue
		}
		tok := z.Token()
		for _, a := range tok.Attr {
			switch a.Key {
			case "id", "name":
				if !strings.HasPrefix(a.Val, UserContentPrefix) {
					t.Errorf("<%s %s=%q> lacks the prefix", tok.Data, a.Key, a.Val)
				}
				ids[a.Val] = true
			case "href", "usemap":
				if len(a.Val) > 1 && a.Val[0] == '#' {
					if !strings.HasPrefix(a.Val, "#"+UserContentPrefix) {
						t.Errorf("<%s %s=%q> lacks the prefix", tok.Data, a.Key, a.Val)
					}
					fragments = append(fragments, a.Val[1:])
				}
			}
		}
	}
	if !document {
		return
	}
	for _, f := range fragments {
		if !ids[f] {
			t.Errorf("in-page link to %q, which is not one of %v", f, slices.Sorted(maps.Keys(ids)))
		}
	}
}
