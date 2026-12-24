package config

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"seroni.logres.io/go/internal/conformance"
)

// The vector is conformance/config/dotenv.json: each case is a file's text and its entries, or
// every failing line as a line number and a kind.

type dotenvVector struct {
	Cases []struct {
		Name    string `json:"name"`
		Text    string `json:"text"`
		Entries *[]struct {
			Name  string `json:"name"`
			Value string `json:"value"`
		} `json:"entries"`
		Errors *[]struct {
			Line int    `json:"line"`
			Kind string `json:"kind"`
		} `json:"errors"`
	} `json:"cases"`
}

func TestDotenvVector(t *testing.T) {
	t.Parallel()
	var v dotenvVector
	conformance.ReadJSON(t, "config/dotenv.json", &v)
	if len(v.Cases) == 0 {
		t.Fatal("config/dotenv.json has no cases")
	}
	for _, c := range v.Cases {
		entries, failures := parseDotenv(c.Text)
		switch {
		case c.Errors != nil:
			var want, got []string
			for _, e := range *c.Errors {
				want = append(want, fmt.Sprintf("%d %s", e.Line, e.Kind))
			}
			for _, f := range failures {
				got = append(got, fmt.Sprintf("%d %s", f.line, f.kind))
			}
			if !slices.Equal(want, got) {
				t.Errorf("%s: failures\n want %q\n  got %q", c.Name, want, got)
			}
		case c.Entries != nil:
			var want, got []string
			for _, e := range *c.Entries {
				want = append(want, fmt.Sprintf("%s=%q", e.Name, e.Value))
			}
			for _, e := range entries {
				got = append(got, fmt.Sprintf("%s=%q", e.name, e.value))
			}
			if len(failures) != 0 || !slices.Equal(want, got) {
				t.Errorf("%s: entries\n want %q\n  got %q (failures %+v)", c.Name, want, got, failures)
			}
		default:
			t.Errorf("%s: the case has neither entries nor errors", c.Name)
		}
	}
}

func TestEveryFailureNamesItsLineAndNeverTheValue(t *testing.T) {
	t.Parallel()
	_, failures := parseDotenv("A=ok\nB=\"secret-value\nC=x #secret-value\n")
	if len(failures) != 2 {
		t.Fatalf("failures %+v", failures)
	}
	for _, f := range failures {
		if msg := failureText(f); msg == "" || strings.Contains(msg, "secret-value") {
			t.Errorf("%q", msg)
		}
	}
	if got := failureText(failures[0]); got != "line 2: B: the closing quote is missing; a quoted value ends on the line it starts on" {
		t.Errorf("%q", got)
	}
}
