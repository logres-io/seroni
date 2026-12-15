package doclinks

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/v2"
	"os"
	"path/filepath"
	"testing"

	"seroni.logres.io/go/internal/b64url"
)

// conformance/document-links/links.json (document-links contract sections 3 and 5.1, step 3): the
// secret's text and hash, the URL, the query parser and the id check. Go reads it; Java compares
// when it is built.

type vectors struct {
	Secrets []struct {
		Name, BytesHex, Text, Sha256Hex string
	} `json:"secrets"`
	URLs []struct {
		Name, Base, Path, ID, SecretText, URL string
	} `json:"urls"`
	Queries []struct {
		Name      string `json:"name"`
		Query     string `json:"query"`
		SecretHex string `json:"secretHex"`
		Refused   bool   `json:"refused"`
	} `json:"queries"`
	IDs []struct {
		Name  string `json:"name"`
		ID    string `json:"id"`
		Valid bool   `json:"valid"`
	} `json:"ids"`
}

func TestConformanceVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "conformance", "document-links", "links.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v, json.MatchCaseInsensitiveNames(true)); err != nil {
		t.Fatal(err)
	}
	if len(v.Secrets) == 0 || len(v.URLs) == 0 || len(v.Queries) == 0 || len(v.IDs) == 0 {
		t.Fatal("an empty section")
	}
	for _, c := range v.Secrets {
		b, _ := hex.DecodeString(c.BytesHex)
		sum := sha256.Sum256(b)
		if b64url.Encode(b) != c.Text || hex.EncodeToString(sum[:]) != c.Sha256Hex {
			t.Errorf("secret %s", c.Name)
		}
		if got, ok := parseSecret("k=" + c.Text); !ok || hex.EncodeToString(got) != c.BytesHex {
			t.Errorf("secret %s does not parse back", c.Name)
		}
	}
	for _, c := range v.URLs {
		secret, err := b64url.Decode(c.SecretText)
		if err != nil {
			t.Fatalf("url %s: %v", c.Name, err)
		}
		if got := linkURL(linkBase(c.Base, c.Path), c.ID, secret); got != c.URL {
			t.Errorf("url %s: %s, want %s", c.Name, got, c.URL)
		}
	}
	for _, c := range v.Queries {
		got, ok := parseSecret(c.Query)
		switch {
		case c.Refused && ok:
			t.Errorf("query %s: accepted", c.Name)
		case !c.Refused && (!ok || hex.EncodeToString(got) != c.SecretHex):
			t.Errorf("query %s: %v %x", c.Name, ok, got)
		}
	}
	for _, c := range v.IDs {
		if validID(c.ID) != c.Valid {
			t.Errorf("id %s: valid %v", c.Name, !c.Valid)
		}
	}
}

func TestLanguageIsTheFirstTag(t *testing.T) {
	for header, want := range map[string]string{
		"": "", "*": "", "af-ZA,en;q=0.8": "af-za", "en;q=0.9": "en", "\tde": "de", "x<script>": "", "zu-ZA-x-private-subtag-very-long-tag-here": "",
	} {
		if got := language(header); got != want {
			t.Errorf("%q: %q, want %q", header, got, want)
		}
	}
}

func TestCheckBaseURL(t *testing.T) {
	for raw, local := range map[string]bool{"https://a.example": false, "http://localhost:8080": true, "https://a.example/billing": false} {
		if msg := checkBaseURL(raw, local); msg != "" {
			t.Errorf("%s: %s", raw, msg)
		}
	}
	for _, raw := range []string{"http://a.example", "https://user@a.example", "https://a.example#x", "https://a.example?", "/relative", "ftp://a.example"} {
		if checkBaseURL(raw, false) == "" {
			t.Errorf("%s accepted outside local and test", raw)
		}
	}
}
