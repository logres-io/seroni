package fwcli

import (
	"strings"
	"testing"
)

// The reader gives what go.yaml.in/yaml/v3 gave for every application.yaml this repository and
// its users had (checked when it replaced the library); these pin the forms they use.
func TestParseFlatYAMLReadsTheFormsApplicationFilesUse(t *testing.T) {
	t.Parallel()
	src := "---\n" +
		"http:\n  port: 8091 # a comment\n  hosts:\n  - a\n  - \"b c\"\n" +
		"database:\n  pool: { max: 10, min-idle: 1, connect-timeout: 5s }\n" +
		"redis:\n  default: { url: \"redis://localhost:6379/0\", timeout: 2s }\n" +
		"a: { b: { c: 1 }, e: [1, 2], f: 'q: r' }\n" +
		"msg: don't\nh: \"has # hash\"\nq: 'it''s'\nesc: \"t\\tq\\\"\"\n" +
		"list: [x, \"y z\"]\nempty: {}\nnone: ~\nblank:\nn: 0042\n" +
		"\n  # an indented comment\nlast:\n  - 1\n"
	m, order, err := parseFlatYAML("application.yaml", []byte(src))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"http.port": "8091", "http.hosts": "a,b c",
		"database.pool.max": "10", "database.pool.min-idle": "1", "database.pool.connect-timeout": "5s",
		"redis.default.url": "redis://localhost:6379/0", "redis.default.timeout": "2s",
		"a.b.c": "1", "a.e": "1,2", "a.f": "q: r",
		"msg": "don't", "h": "has # hash", "q": "it's", "esc": "t\tq\"",
		"list": "x,y z", "none": "", "blank": "", "n": "0042", "last": "1",
	}
	if len(m) != len(want) {
		t.Errorf("got %d keys, want %d: %v", len(m), len(want), m)
	}
	for k, v := range want {
		if m[k] != v {
			t.Errorf("%s = %q, want %q", k, m[k], v)
		}
	}
	if order[0] != "http.port" || order[len(order)-1] != "last" {
		t.Errorf("order = %v", order)
	}
}

func TestParseFlatYAMLRefusesWhatItDoesNotRead(t *testing.T) {
	t.Parallel()
	for name, src := range map[string]string{
		"anchor":          "a: &x 1\n",
		"alias":           "a: *x\n",
		"tag":             "a: !!str 1\n",
		"block scalar":    "a: |\n  text\n",
		"folded":          "a: >\n  text\n",
		"multi-line":      "a: one\n  two\n",
		"second document": "a: 1\n---\nb: 2\n",
		"list of maps":    "a:\n  - b: 1\n",
		"nested list":     "a: [[1]]\n",
		"open flow":       "a: { b: 1,\n  c: 2 }\n",
		"tab indent":      "a:\n\tb: 1\n",
		"top-level list":  "- a\n",
		"bad escape":      "a: \"\\q\"\n",
	} {
		if _, _, err := parseFlatYAML("f.yaml", []byte(src)); err == nil {
			t.Errorf("%s: no error", name)
		} else if !strings.HasPrefix(err.Error(), "f.yaml") {
			t.Errorf("%s: error does not name the file: %v", name, err)
		}
	}
}
