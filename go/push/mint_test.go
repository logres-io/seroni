package push

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/internal/b64url"
	"seroni.logres.io/go/internal/conformance"
)

// The runner of conformance/push/mint.json: the tickets a service mints, byte for byte.

type mintCase struct {
	Name         string         `json:"name"`
	Client       string         `json:"client"`
	Principal    *string        `json:"principal"`
	Topics       jsontext.Value `json:"topics"`
	ProofKey     *string        `json:"proofKey"`
	StreamExpiry *int64         `json:"streamExpiry"`
	Expect       struct {
		Refused bool   `json:"refused"`
		Token   string `json:"token"`
		Header  string `json:"header"`
		Payload string `json:"payload"`
	} `json:"expect"`
}

func TestMintVector(t *testing.T) {
	t.Parallel()
	var v struct {
		Now  int64 `json:"now"`
		Keys struct {
			Current struct {
				Kid  string `json:"kid"`
				Seed string `json:"seed"`
			} `json:"current"`
		} `json:"keys"`
		Cases []mintCase `json:"cases"`
	}
	if err := json.Unmarshal(conformance.ReadFile(t, "push/mint.json"), &v); err != nil {
		t.Fatal(err)
	}
	n, err := tryNode(t, platformDatabase(t), nodeConfig{
		service: true, declare: func(*Declared) {}, opts: []Option{Application(fw.MustApplicationCode("fulfil"))}, clock: fwtest.NewClock(time.Unix(v.Now, 0).UTC()),
		env: map[string]string{"PUSH_TICKET_KEY": v.Keys.Current.Kid + ":" + v.Keys.Current.Seed},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			var topics []string
			if string(c.Topics) != "" && c.Topics[0] == '[' {
				if err := json.Unmarshal(c.Topics, &topics); err != nil {
					t.Fatal(err)
				}
			} else { // {"generate": ...}: fulfil:order:o0 to o100
				for i := range 101 {
					topics = append(topics, fmt.Sprintf("fulfil:order:o%d", i))
				}
			}
			cx := fw.ContextFor(fw.MustClientID(c.Client))
			if c.Principal != nil {
				cx = cx.WithPrincipal(fw.MustPrincipalID(*c.Principal))
			}
			var o TicketOptions
			if c.ProofKey != nil {
				o.ProofKey = *c.ProofKey
			}
			if c.StreamExpiry != nil {
				o.StreamExpiry = time.Unix(*c.StreamExpiry, 0).UTC()
			}
			token, err := n.p.TicketWith(cx, o, topics...)
			if c.Expect.Refused {
				if err == nil || token != "" {
					t.Fatalf("minted %q, %v; want a refusal", token, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if token != c.Expect.Token {
				t.Errorf("token\n got %s\nwant %s", token, c.Expect.Token)
			}
			parts := strings.Split(token, ".")
			if len(parts) != 3 {
				t.Fatalf("token %s has %d parts", token, len(parts))
			}
			for i, want := range []string{c.Expect.Header, c.Expect.Payload} {
				got, err := b64url.Decode(parts[i])
				if err != nil || string(got) != want {
					t.Errorf("part %d is %s, %v; want %s", i, got, err, want)
				}
			}
		})
	}
}
