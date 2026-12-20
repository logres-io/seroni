package auth

import (
	"strings"
	"testing"
)

// The remembered login hint lowers ASCII letters only and counts its limit in UTF-8 bytes, so Go,
// Java, Rust and TypeScript keep the same hint for the same email.
func TestSanitizeLoginHintLowersASCIIOnly(t *testing.T) {
	cases := []struct{ in, want string }{
		{"  Ada@Example.TEST ", "ada@example.test"},
		{"ÄDA@Example.test", "Äda@example.test"},
		{"ǅA@example.test", "ǅa@example.test"},
		{"ada@example.test@x", ""},
		{"a da@example.test", ""},
		{"@example.test", ""},
		// 163 characters but 322 UTF-8 bytes: refused (the limit is bytes, not characters).
		{strings.Repeat("é", 159) + "@x.y", ""},
		{strings.Repeat("a", 314) + "@x.test", ""},                                   // 321 bytes
		{strings.Repeat("a", 313) + "@x.test", strings.Repeat("a", 313) + "@x.test"}, // 320 bytes
	}
	for _, c := range cases {
		if got := sanitizeLoginHint(c.in); got != c.want {
			t.Errorf("sanitizeLoginHint(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
