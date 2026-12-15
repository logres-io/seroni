package theme_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"seroni.logres.io/go/ui/theme"
)

// repo is the repository root, from this package's directory.
const repo = "../../.."

func readJSON(t *testing.T, rel string, into any) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(repo, rel))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, into); err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
}

func TestValueVectors(t *testing.T) {
	var doc struct {
		Cases []struct {
			Token string `json:"token"`
			Value string `json:"value"`
			OK    bool   `json:"ok"`
		} `json:"cases"`
	}
	readJSON(t, "conformance/ui-theme/values.json", &doc)
	if len(doc.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range doc.Cases {
		p := theme.CheckValue(c.Token, c.Value)
		if (p == "") != c.OK {
			t.Errorf("%s %q: accepted=%v, want %v (%s)", c.Token, c.Value, p == "", c.OK, p)
		}
		if p != "" && c.Value != "" && strings.Contains(p, c.Value) {
			t.Errorf("%s: the problem repeats the value: %s", c.Token, p)
		}
	}
}

func TestThemeFileVectors(t *testing.T) {
	var doc struct {
		Cases []struct {
			Name string `json:"name"`
			CSS  string `json:"css"`
			OK   bool   `json:"ok"`
		} `json:"cases"`
	}
	readJSON(t, "conformance/ui-theme/theme-files.json", &doc)
	for _, c := range doc.Cases {
		err := theme.CheckFile([]byte(c.CSS))
		if (err == nil) != c.OK {
			t.Errorf("%s: accepted=%v, want %v (%v)", c.Name, err == nil, c.OK, err)
		}
	}
}

func TestTheExampleThemePassesTheCheck(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(repo, "ui-kit/theme/example-theme.css"))
	if err != nil {
		t.Fatal(err)
	}
	if err := theme.CheckFile(b); err != nil {
		t.Fatal(err)
	}
}

func TestAFileErrorNamesTheLine(t *testing.T) {
	err := theme.CheckFile([]byte(":root {\n  --radius-md: 6px;\n  --primray: #000;\n}\n"))
	if err == nil || !strings.Contains(err.Error(), "line 3") || !strings.Contains(err.Error(), "--primray") {
		t.Fatalf("got %v", err)
	}
}

// declared returns the custom properties declared in a block of tokens.css that starts with header.
func declared(t *testing.T, css, header string) []string {
	t.Helper()
	i := strings.Index(css, header)
	if i < 0 {
		t.Fatalf("tokens.css has no %q block", header)
	}
	block, _, found := strings.Cut(css[i:], "\n}")
	if !found {
		t.Fatalf("the %q block is not closed", header)
	}
	var out []string
	for _, m := range regexp.MustCompile(`(?m)^\s*(--[a-z0-9-]+)\s*:`).FindAllStringSubmatch(block, -1) {
		out = append(out, m[1])
	}
	return out
}

// The list and the defaults agree (contract section 18 rule 1): tokens.css declares every listed token, every
// mode token in both :root and .dark, and nothing outside the list in @theme, :root and .dark.
func TestTokensCSSDeclaresExactlyTheList(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(repo, "ui-kit/theme/tokens.css"))
	if err != nil {
		t.Fatal(err)
	}
	css := string(b)
	themed := declared(t, css, "\n@theme {")
	root := declared(t, css, "\n:root {")
	dark := declared(t, css, "\n.dark {")
	for _, name := range slices.Concat(themed, root, dark) {
		if _, ok := theme.Lookup(name); !ok {
			t.Errorf("tokens.css declares %s, which tokens.json does not list", name)
		}
	}
	for _, tok := range theme.Tokens() {
		inRoot := slices.Contains(themed, tok.Name) || slices.Contains(root, tok.Name)
		if !inRoot {
			t.Errorf("tokens.css does not declare %s", tok.Name)
		}
		if tok.Kind.Mode() != slices.Contains(dark, tok.Name) {
			t.Errorf("%s: a mode token is declared in .dark and no other token is (mode=%v)", tok.Name, tok.Kind.Mode())
		}
	}
	if len(theme.Tokens()) < 100 {
		t.Fatalf("only %d tokens listed", len(theme.Tokens()))
	}
}

func TestCSSIsSortedAndOmitsEmptyRules(t *testing.T) {
	v := theme.Values{
		Root: map[string]string{"--ring": "#000", "--background": "#fff"},
		Dark: map[string]string{"--ring": "#fff", "--background": "#000"},
	}
	want := ":root{--background:#fff;--ring:#000}\n.dark{--background:#000;--ring:#fff}\n"
	if got := v.CSS(); got != want {
		t.Fatalf("got %q", got)
	}
	if got := (theme.Values{Root: map[string]string{"--radius-md": "4px"}}).CSS(); got != ":root{--radius-md:4px}\n" {
		t.Fatalf("got %q", got)
	}
}

func TestCSSOfARefusedOverridePanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("no panic")
		}
	}()
	_ = theme.Values{Root: map[string]string{"--primary": "red;}"}}.CSS()
}
