package mail

import (
	"encoding/json/jsontext"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/javafmt"
)

// Item returns the batch item a MAIL row carries for m with the id id, written for cx's client
// (mail contract section 5): for tests that compare what the outbox holds.
//
// It is the batch item a MAIL row carries as its payload (mail contract section 5), its members
// in the contract's order, each written only when set except id, type, to, subject and
// correlationId: id, type, to, cc, bcc, sender, replyTo, subject, text, html, reference,
// correlationId, clientCode (the Context's client, unless it is [fw.PlatformClient]),
// idempotencyKey, expiresAt (as Java's Instant.toString). An address is {"address","name"}, the
// name only when set. Escaped as the Java writer escapes (upper-case hex).
func Item(cx fw.Context, id string, m Message) string {
	var o object
	o.str("id", id)
	o.str("type", m.typ.Code())
	o.addresses("to", m.to)
	if len(m.cc) > 0 {
		o.addresses("cc", m.cc)
	}
	if len(m.bcc) > 0 {
		o.addresses("bcc", m.bcc)
	}
	o.optional("sender", m.sender)
	o.optional("replyTo", m.replyTo)
	o.str("subject", m.subject)
	o.optional("text", m.text)
	o.optional("html", m.html)
	o.optional("reference", m.reference)
	o.str("correlationId", cx.Correlation().String())
	if cx.Client() != fw.PlatformClient {
		o.str("clientCode", cx.Client().String())
	}
	o.optional("idempotencyKey", m.idempotencyKey)
	if m.hasExpiry {
		o.str("expiresAt", javafmt.Instant(m.expiresAt))
	}
	return string(javafmt.UpperHexEscapes(append(o.b, '}')))
}

// object writes a JSON object with its members in the order they are added.
type object struct{ b []byte }

func (o *object) key(k string) {
	if len(o.b) == 0 {
		o.b = append(o.b, '{')
	} else {
		o.b = append(o.b, ',')
	}
	o.b, _ = jsontext.AppendQuote(o.b, k)
	o.b = append(o.b, ':')
}

func (o *object) str(k, v string) { o.key(k); o.b, _ = jsontext.AppendQuote(o.b, v) }

func (o *object) optional(k, v string) {
	if v != "" {
		o.str(k, v)
	}
}

func (o *object) addresses(k string, list []Address) {
	o.key(k)
	o.b = append(o.b, '[')
	for i, a := range list {
		if i > 0 {
			o.b = append(o.b, ',')
		}
		var e object
		e.str("address", a.Address)
		e.optional("name", a.Name)
		o.b = append(append(o.b, e.b...), '}')
	}
	o.b = append(o.b, ']')
}
