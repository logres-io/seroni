package mail

import (
	"encoding/json"
	"mime"
	"net/textproto"
	"strings"
	"testing"

	netmail "net/mail"

	"seroni.logres.io/go/internal/conformance"
)

// conformance/mail/smtp.json: the message `mail.driver=smtp` sends for a MAIL row's payload, and the
// address of the SMTP envelope. The multipart boundary is random: the vector writes it as "BOUNDARY".
func TestSMTPMessagesAreTheVectors(t *testing.T) {
	t.Parallel()
	var v struct {
		Cases []struct {
			Name     string          `json:"name"`
			From     string          `json:"from"`
			Payload  json.RawMessage `json:"payload"`
			Envelope string          `json:"envelope"`
			Message  string          `json:"message"`
		} `json:"cases"`
		InvalidFrom []string `json:"invalidFrom"`
	}
	conformance.ReadJSON(t, "mail/smtp.json", &v)
	if len(v.Cases) == 0 || len(v.InvalidFrom) == 0 {
		t.Fatal("smtp.json has no cases")
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			if got, err := parseEnvelopeAddress(c.From); err != nil || got != c.Envelope {
				t.Errorf("envelope %q, %v, want %q", got, err, c.Envelope)
			}
			var p outboxPayload
			if err := json.Unmarshal(c.Payload, &p); err != nil {
				t.Fatal(err)
			}
			raw, err := buildMIMEMessage(c.From, p)
			if err != nil {
				t.Fatal(err)
			}
			got := string(raw)
			m, err := netmail.ReadMessage(strings.NewReader(got))
			if err != nil {
				t.Fatal(err)
			}
			if _, params, err := mime.ParseMediaType(m.Header.Get(textproto.CanonicalMIMEHeaderKey("content-type"))); err != nil {
				t.Fatal(err)
			} else if b := params["boundary"]; b != "" {
				got = strings.ReplaceAll(got, b, "BOUNDARY")
			}
			conformance.EqualBytes(t, "smtp.json "+c.Name, []byte(c.Message), []byte(got))
		})
	}
	for _, from := range v.InvalidFrom {
		if got, err := parseEnvelopeAddress(from); err == nil {
			t.Errorf("the from address %q is accepted as %q", from, got)
		}
	}
}
