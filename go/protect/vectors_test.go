package protect_test

import (
	"encoding/hex"
	"errors"
	"slices"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/protect"
)

// The runner of conformance/protect (data-protection contract section 4): the bytes a Java replica
// must reproduce. Every case goes through the built module; only the nonce is pinned, by the hook
// of the package's tests.

type sealVectors struct {
	Seal []struct {
		Name      string `json:"name"`
		Ring      string `json:"ring"`
		Client    string `json:"client"`
		Field     string `json:"field"`
		Nonce     string `json:"nonce"`
		Plaintext string `json:"plaintext"`
		Sealed    string `json:"sealed"`
	} `json:"seal"`
	Open []struct {
		Name   string  `json:"name"`
		Ring   *string `json:"ring"`
		Client string  `json:"client"`
		Field  string  `json:"field"`
		Sealed string  `json:"sealed"`
		Expect struct {
			Outcome   string  `json:"outcome"`
			Plaintext *string `json:"plaintext"`
		} `json:"expect"`
	} `json:"open"`
}

type indexVectors struct {
	Cases []struct {
		Name       string   `json:"name"`
		Ring       string   `json:"ring"`
		Field      string   `json:"field"`
		Normalised string   `json:"normalised"`
		Values     []string `json:"values"`
	} `json:"cases"`
}

type keyringVectors struct {
	Cases []struct {
		Name   string `json:"name"`
		Secret string `json:"secret"`
		Expect struct {
			Outcome  string   `json:"outcome"`
			Kids     []string `json:"kids"`
			ErasedAt *string  `json:"erasedAt"`
		} `json:"expect"`
	} `json:"cases"`
}

// vectorFields declares a field per label a vector names, without normalising: the vectors give
// the text as it is sealed and hashed.
func vectorFields(labels ...string) map[string]protect.Field {
	out := map[string]protect.Field{}
	for _, l := range labels {
		if _, ok := out[l]; !ok {
			out[l] = protect.NewField(l)
		}
	}
	return out
}

func fieldList(m map[string]protect.Field) []protect.Field {
	out := make([]protect.Field, 0, len(m))
	for _, f := range m {
		out = append(out, f)
	}
	return out
}

func TestVectorsSealAndOpen(t *testing.T) {
	t.Parallel()
	var v sealVectors
	conformance.ReadJSON(t, "protect/seal.json", &v)
	if len(v.Seal) < 8 || len(v.Open) < 25 {
		t.Fatalf("the vector file lost cases: %d seal, %d open", len(v.Seal), len(v.Open))
	}
	var labels []string
	for _, c := range v.Seal {
		labels = append(labels, c.Field)
	}
	for _, c := range v.Open {
		labels = append(labels, c.Field)
	}
	fields := vectorFields(labels...)
	f := newFleet()
	r := f.replica(t, setup{fields: fieldList(fields)})

	for _, c := range v.Seal {
		client := fw.MustClientID(c.Client)
		nonce, err := hex.DecodeString(c.Nonce)
		if err != nil || len(nonce) != 12 {
			t.Fatalf("%s: nonce %q", c.Name, c.Nonce)
		}
		f.keys.Set(client, keyName, c.Ring)
		r.p.SetRandom(func(b []byte) error {
			if len(b) != len(nonce) {
				return errors.New("only a nonce is drawn when the client has a key")
			}
			copy(b, nonce)
			return nil
		})
		sealed, err := r.p.Seal(t.Context(), fw.ContextFor(client), fields[c.Field], protect.NewValue(c.Plaintext))
		if err != nil {
			t.Fatalf("%s: seal: %v", c.Name, err)
		}
		conformance.EqualBytes(t, "protect/seal.json "+c.Name, []byte(c.Sealed), []byte(sealed))
		r.mustOpen(client, fields[c.Field], sealed, "opened:"+c.Plaintext)
		f.keys.Delete(client, keyName)
	}

	for _, c := range v.Open {
		client := fw.MustClientID(c.Client)
		if c.Ring != nil {
			f.keys.Set(client, keyName, *c.Ring)
		}
		got, err := r.open(client, fields[c.Field], c.Sealed)
		switch c.Expect.Outcome {
		case "opened":
			if err != nil || c.Expect.Plaintext == nil || got != "opened:"+*c.Expect.Plaintext {
				t.Errorf("%s: got %q %v", c.Name, got, err)
			}
		case "erased":
			if err != nil || got != "erased" {
				t.Errorf("%s: got %q %v, want erased", c.Name, got, err)
			}
		case "malformed":
			if !errors.Is(err, protect.ErrMalformed) {
				t.Errorf("%s: got %q %v, want malformed", c.Name, got, err)
			}
		default:
			t.Errorf("%s: unknown outcome %q", c.Name, c.Expect.Outcome)
		}
		f.keys.Delete(client, keyName)
	}
	// nothing of a key, and no stored text, reached the log, whatever the outcome
	r.noLeak(testKey0, testKey1, testKey2, v.Seal[0].Sealed, v.Seal[0].Plaintext)
}

func TestVectorsIndex(t *testing.T) {
	t.Parallel()
	var v indexVectors
	conformance.ReadJSON(t, "protect/index.json", &v)
	if len(v.Cases) < 6 {
		t.Fatalf("the vector file lost cases: %d", len(v.Cases))
	}
	var labels []string
	for _, c := range v.Cases {
		labels = append(labels, c.Field)
	}
	fields := vectorFields(labels...)
	f := newFleet()
	r := f.replica(t, setup{fields: fieldList(fields)})
	cx := fw.ContextFor(acme)
	for _, c := range v.Cases {
		f.keys.Set(acme, keyName, c.Ring)
		got, err := r.p.SearchValues(t.Context(), cx, fields[c.Field], protect.NewValue(c.Normalised))
		if err != nil || !slices.Equal(got, c.Values) {
			t.Errorf("%s: search values %v %v, want %v", c.Name, got, err, c.Values)
		}
		// the value to store is the one under the current key
		stored, err := r.p.Index(t.Context(), cx, fields[c.Field], protect.NewValue(c.Normalised))
		if err != nil || stored != c.Values[0] {
			t.Errorf("%s: index %q %v, want %q", c.Name, stored, err, c.Values[0])
		}
	}
}

func TestVectorsKeyRings(t *testing.T) {
	t.Parallel()
	var v keyringVectors
	conformance.ReadJSON(t, "protect/keyrings.json", &v)
	if len(v.Cases) < 25 {
		t.Fatalf("the vector file lost cases: %d", len(v.Cases))
	}
	f, r := one(t)
	cx := fw.ContextFor(acme)
	for _, c := range v.Cases {
		outcome, kids, erasedAt := protect.ReadSecret(c.Secret)
		if outcome != c.Expect.Outcome || !slices.Equal(kids, c.Expect.Kids) {
			t.Errorf("%s: read as %s %v, want %s %v", c.Name, outcome, kids, c.Expect.Outcome, c.Expect.Kids)
			continue
		}
		wantAt := time.Time{}
		if c.Expect.ErasedAt != nil {
			var err error
			if wantAt, err = time.Parse(time.RFC3339, *c.Expect.ErasedAt); err != nil {
				t.Fatalf("%s: erasedAt %q", c.Name, *c.Expect.ErasedAt)
			}
		}
		if !erasedAt.Equal(wantAt) {
			t.Errorf("%s: erased at %v, want %v", c.Name, erasedAt, wantAt)
		}
		// and what the module does with such a secret
		if c.Secret == "" {
			continue // the stores read an empty secret as "no such secret"
		}
		f.keys.Set(acme, keyName, c.Secret)
		before := f.keys.puts.Load()
		got, err := r.p.Provision(t.Context(), cx)
		switch c.Expect.Outcome {
		case "ring":
			if err != nil || got.Created || got.KeyID != c.Expect.Kids[0] {
				t.Errorf("%s: provision %+v %v", c.Name, got, err)
			}
		case "erased":
			if !errors.Is(err, protect.ErrErased) {
				t.Errorf("%s: provision %v, want ERASED", c.Name, err)
			}
		case "refused":
			if !errors.Is(err, protect.ErrUnavailable) {
				t.Errorf("%s: provision %v, want unavailable", c.Name, err)
			}
		}
		if f.keys.puts.Load() != before || f.keys.ring(acme) != c.Secret {
			t.Errorf("%s: the secret was written to", c.Name)
		}
	}
	r.noLeak(testKey0, testKey1, testKey2)
}
