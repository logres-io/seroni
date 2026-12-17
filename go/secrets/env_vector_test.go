package secrets_test

import (
	"fmt"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/secrets"
)

// envVector is conformance/secrets/env.json: the prefix rule, the variable name and the lookup of the
// env driver (docs/contracts/secrets.md section 4), the same for every implementation.
type envVector struct {
	Description string `json:"description"`
	HowToRun    string `json:"howToRun"`
	Prefixes    []struct {
		Name   string         `json:"name"`
		Prefix string         `json:"prefix"`
		Expect map[string]any `json:"expect"`
	} `json:"prefixes"`
	Variables []struct {
		Name   string         `json:"name"`
		Prefix string         `json:"prefix"`
		Client string         `json:"client"`
		Secret string         `json:"secret"`
		Expect map[string]any `json:"expect"`
	} `json:"variables"`
	Finds []struct {
		Name        string            `json:"name"`
		Prefix      string            `json:"prefix"`
		Environment map[string]string `json:"environment"`
		Client      string            `json:"client"`
		Secret      string            `json:"secret"`
		Expect      map[string]any    `json:"expect"`
	} `json:"finds"`
}

// outcome is what a (client, secret) lookup came to, in the vocabulary of the vector.
type outcome struct {
	kind  string // found, notFound, refused, invalidName
	value string
}

func lookupOutcome(t *testing.T, prefix string, env map[string]string, client, secret string) outcome {
	t.Helper()
	ref, err := secrets.NewRef("", secret)
	if err != nil {
		return outcome{kind: "invalidName"}
	}
	res, _, err := build(t, env, nil, "", secrets.WithStore("env", secrets.Env(prefix)))
	if err != nil {
		t.Fatalf("building the store with prefix %q: %v", prefix, err)
	}
	cid, err := fw.ParseClientID(client)
	if err != nil {
		t.Fatalf("the client %q cannot be held by fw.ClientID; the vector must not contain it: %v", client, err)
	}
	got, err := res.Resolve(t.Context(), cid, ref)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	switch r := got.(type) {
	case secrets.Found:
		return outcome{kind: "found", value: r.Secret.Reveal()}
	case secrets.NotFound:
		return outcome{kind: "notFound"}
	case secrets.Refused:
		return outcome{kind: "refused"}
	default:
		t.Fatalf("unknown result %#v", got)
		return outcome{}
	}
}

// expectOf reads an expect object: exactly one key, of a shape the runner knows.
func expectOf(t *testing.T, e map[string]any, allowed ...string) (key string, val any) {
	t.Helper()
	if len(e) != 1 {
		t.Fatalf("expect must have exactly one key, has %v", e)
	}
	for k, v := range e {
		for _, a := range allowed {
			if k != a {
				continue
			}
			switch k {
			case "valid", "refused", "invalidName", "notFound":
				if b, ok := v.(bool); !ok || (k != "valid" && !b) {
					t.Fatalf("expect %q must be a boolean (true), is %#v", k, v)
				}
			case "variable", "found":
				if _, ok := v.(string); !ok {
					t.Fatalf("expect %q must be a string, is %#v", k, v)
				}
			}
			return k, v
		}
		t.Fatalf("expect has an unknown shape %q (allowed here: %v)", k, allowed)
	}
	return "", nil
}

func readEnvVector(t *testing.T) envVector {
	t.Helper()
	var v envVector
	conformance.ReadJSON(t, "secrets/env.json", &v)
	if v.Description == "" || v.HowToRun == "" {
		t.Fatal("description and howToRun must be present")
	}
	if len(v.Prefixes) == 0 || len(v.Variables) == 0 || len(v.Finds) == 0 {
		t.Fatalf("a section is empty: %d prefixes, %d variables, %d finds", len(v.Prefixes), len(v.Variables), len(v.Finds))
	}
	return v
}

func TestEnvVectorPrefixes(t *testing.T) {
	t.Parallel()
	for _, c := range readEnvVector(t).Prefixes {
		t.Run(c.Name, func(t *testing.T) {
			_, val := expectOf(t, c.Expect, "valid")
			_, _, err := build(t, nil, nil, "", secrets.WithStore("env", secrets.Env(c.Prefix)))
			if valid := val.(bool); valid != (err == nil) {
				t.Fatalf("prefix %q: want valid=%v, build error: %v", c.Prefix, valid, err)
			}
		})
	}
}

// A variable case is proved by giving the store an environment of exactly the expected variable: the
// secret is found only if the store reads that name. A refusal is proved with the variable a lossy
// encoding would read set.
func TestEnvVectorVariables(t *testing.T) {
	t.Parallel()
	for _, c := range readEnvVector(t).Variables {
		t.Run(c.Name, func(t *testing.T) {
			key, val := expectOf(t, c.Expect, "variable", "refused", "invalidName")
			switch key {
			case "variable":
				got := lookupOutcome(t, c.Prefix, map[string]string{val.(string): "x"}, c.Client, c.Secret)
				if got.kind != "found" {
					t.Fatalf("with only %s set the store answered %q, so it reads another variable", val, got.kind)
				}
			default:
				lossy := c.Prefix + fmt.Sprintf("%s__%s", upperUnderscore(c.Client), upperUnderscore(c.Secret))
				got := lookupOutcome(t, c.Prefix, map[string]string{lossy: "x"}, c.Client, c.Secret)
				if got.kind != key {
					t.Fatalf("want %s, got %q", key, got.kind)
				}
			}
		})
	}
}

func upperUnderscore(s string) string {
	b := []byte(s)
	for i, c := range b {
		switch {
		case c >= 'a' && c <= 'z':
			b[i] = c - 32
		case c == '-':
			b[i] = '_'
		}
	}
	return string(b)
}

func TestEnvVectorFinds(t *testing.T) {
	t.Parallel()
	for _, c := range readEnvVector(t).Finds {
		t.Run(c.Name, func(t *testing.T) {
			key, val := expectOf(t, c.Expect, "found", "notFound", "refused", "invalidName")
			got := lookupOutcome(t, c.Prefix, c.Environment, c.Client, c.Secret)
			if got.kind != key {
				t.Fatalf("want %s, got %q (value %q)", key, got.kind, got.value)
			}
			if key == "found" && got.value != val.(string) {
				t.Fatalf("value %q, want %q", got.value, val)
			}
		})
	}
}
