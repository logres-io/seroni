package mail_test

import (
	"bytes"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/javafmt"
	"seroni.logres.io/go/mail"
)

// conformance/mail/messages.json: the message builder's refusals and the exact batch item of a MAIL
// row (mail contract sections 3 and 5). Go writes the file and Java compares (mail ruling 10).

// The vector's types: the same code, one given to mail.Declare and one never given to it.
var (
	vectorType     = mail.NewType("test:billing:invoice:issued", "Invoice issued", "")
	undeclaredType = mail.NewType("test:billing:invoice:issued", "Invoice issued", "")
)

func init() {
	app := fw.New("test", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithOutput(io.Discard, io.Discard))
	mail.Declare(app, vectorType)
}

type vectorFile struct {
	Description string       `json:"description"`
	HowToRun    string       `json:"howToRun"`
	Cases       []vectorCase `json:"cases"`
}

type vectorCase struct {
	Name    string         `json:"name"`
	Note    string         `json:"note"`
	Context *vectorContext `json:"context"`
	ID      string         `json:"id"`
	Message jsontext.Value `json:"message"`
	Expect  struct {
		Item    jsontext.Value `json:"item"`
		Refused string         `json:"refused"`
	} `json:"expect"`
}

type vectorContext struct {
	Client      string `json:"client"`
	Correlation string `json:"correlation"`
}

type vectorAddress struct {
	Address string `json:"address"`
	Name    string `json:"name"`
}

type vectorMessage struct {
	Declared       *bool           `json:"declared"`
	To             []vectorAddress `json:"to"`
	Cc             []vectorAddress `json:"cc"`
	Bcc            []vectorAddress `json:"bcc"`
	Sender         *string         `json:"sender"`
	ReplyTo        *string         `json:"replyTo"`
	Subject        *string         `json:"subject"`
	Text           *string         `json:"text"`
	HTML           *string         `json:"html"`
	Reference      *string         `json:"reference"`
	IdempotencyKey *string         `json:"idempotencyKey"`
	ExpiresAt      *string         `json:"expiresAt"`
}

func readVectors(t *testing.T) vectorFile {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "conformance", "mail", "messages.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f vectorFile
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if f.Description == "" || f.HowToRun == "" || len(f.Cases) == 0 {
		t.Fatal("the vector file has no description, howToRun or cases")
	}
	return f
}

// expand replaces every {repeat, times} object of a JSON value with the string it stands for,
// keeping the members of every other object in their order.
func expand(t *testing.T, v jsontext.Value) jsontext.Value {
	t.Helper()
	switch v.Kind() { //nolint:exhaustive // only objects and arrays hold other values
	case '{':
		var r struct {
			Repeat *string `json:"repeat"`
			Times  *int    `json:"times"`
		}
		if json.Unmarshal(v, &r, json.RejectUnknownMembers(true)) == nil && r.Repeat != nil && r.Times != nil {
			s, err := jsontext.AppendQuote(nil, strings.Repeat(*r.Repeat, *r.Times))
			if err != nil {
				t.Fatal(err)
			}
			return s
		}
		return walk(t, v, true)
	case '[':
		return walk(t, v, false)
	}
	return v
}

func walk(t *testing.T, v jsontext.Value, object bool) jsontext.Value {
	t.Helper()
	dec := jsontext.NewDecoder(bytes.NewReader(v))
	var out bytes.Buffer
	enc := jsontext.NewEncoder(&out)
	open, err := dec.ReadToken()
	if err != nil {
		t.Fatal(err)
	}
	must(t, enc.WriteToken(open))
	for dec.PeekKind() != '}' && dec.PeekKind() != ']' {
		if object {
			name, err := dec.ReadToken()
			if err != nil {
				t.Fatal(err)
			}
			must(t, enc.WriteToken(name))
		}
		member, err := dec.ReadValue()
		if err != nil {
			t.Fatal(err)
		}
		must(t, enc.WriteValue(expand(t, member.Clone())))
	}
	closing, err := dec.ReadToken()
	if err != nil {
		t.Fatal(err)
	}
	must(t, enc.WriteToken(closing))
	return bytes.TrimSpace(out.Bytes())
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func buildVector(t *testing.T, raw jsontext.Value) (mail.Message, error) {
	t.Helper()
	var vm vectorMessage
	if err := json.Unmarshal(expand(t, raw), &vm, json.RejectUnknownMembers(true)); err != nil {
		t.Fatal(err)
	}
	typ := vectorType
	if vm.Declared != nil && !*vm.Declared {
		typ = undeclaredType
	}
	addrs := func(list []vectorAddress) []mail.Address {
		out := make([]mail.Address, len(list))
		for i, a := range list {
			out[i] = mail.Named(a.Address, a.Name)
		}
		return out
	}
	opts := []mail.Option{mail.To(addrs(vm.To)...)}
	if len(vm.Cc) > 0 {
		opts = append(opts, mail.Cc(addrs(vm.Cc)...))
	}
	if len(vm.Bcc) > 0 {
		opts = append(opts, mail.Bcc(addrs(vm.Bcc)...))
	}
	for _, f := range []struct {
		v   *string
		opt func(string) mail.Option
	}{
		{vm.Sender, mail.Sender},
		{vm.ReplyTo, mail.ReplyTo},
		{vm.Subject, mail.Subject},
		{vm.Text, mail.Text},
		{vm.HTML, mail.HTML},
		{vm.Reference, mail.Reference},
		{vm.IdempotencyKey, mail.IdempotencyKey},
	} {
		if f.v != nil {
			opts = append(opts, f.opt(*f.v))
		}
	}
	if vm.ExpiresAt != nil {
		at, err := time.Parse(time.RFC3339Nano, *vm.ExpiresAt)
		if err != nil {
			t.Fatal(err)
		}
		opts = append(opts, mail.ExpiresAt(at))
	}
	return mail.New(typ, opts...)
}

func TestMessageVectors(t *testing.T) {
	t.Parallel()
	f := readVectors(t)
	items, refusals := 0, 0
	for _, c := range f.Cases {
		m, err := buildVector(t, c.Message)
		switch {
		case c.Expect.Refused != "":
			refusals++
			var ie *mail.InvalidMessageError
			if !errors.As(err, &ie) || ie.Reason != c.Expect.Refused {
				t.Errorf("%s: error %v, want the reason %s", c.Name, err, c.Expect.Refused)
			}
		case err != nil:
			t.Errorf("%s: refused: %v", c.Name, err)
		default:
			items++
			if c.Context == nil {
				t.Fatalf("%s: no context", c.Name)
			}
			cx, cerr := fw.NewContext(fw.MustClientID(c.Context.Client), fw.MustCorrelationID(c.Context.Correlation))
			if cerr != nil {
				t.Fatal(cerr)
			}
			want := string(javafmt.UpperHexEscapes(expand(t, c.Expect.Item)))
			if got := mail.Item(cx, c.ID, m); got != want {
				t.Errorf("%s: item\n got %s\nwant %s", c.Name, clip(got), clip(want))
			}
		}
	}
	if items < 5 || refusals < 40 {
		t.Errorf("read %d items and %d refusals; the file has lost cases", items, refusals)
	}
}

func clip(s string) string {
	if len(s) > 600 {
		return s[:600] + "..."
	}
	return s
}
