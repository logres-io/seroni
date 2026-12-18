package mail

import (
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

// The reasons a message is refused by [New] (the [InvalidMessageError]'s Reason; mail contract
// section 3).
const (
	// ReasonTypeNotDeclared: the zero Type, or one that was not given to [Declare].
	ReasonTypeNotDeclared = "TYPE_NOT_DECLARED"
	// ReasonNoRecipient: no To recipient.
	ReasonNoRecipient = "NO_RECIPIENT"
	// ReasonTooManyRecipients: more than 50 recipients in To, Cc and Bcc together.
	ReasonTooManyRecipients = "TOO_MANY_RECIPIENTS"
	// ReasonInvalidAddress: a recipient's or the reply-to address breaks the address rule.
	ReasonInvalidAddress = "INVALID_ADDRESS"
	// ReasonInvalidName: a display name longer than 100 characters or with a control character.
	ReasonInvalidName = "INVALID_NAME"
	// ReasonHeaderInjection: a carriage return or line feed in the subject, a display name, an address or
	// the reference.
	ReasonHeaderInjection = "HEADER_INJECTION"
	// ReasonInvalidSender: a sender code that does not match [a-z][a-z0-9-]*.
	ReasonInvalidSender = "INVALID_SENDER"
	// ReasonInvalidSubject: no subject, more than 255 characters, or a control character.
	ReasonInvalidSubject = "INVALID_SUBJECT"
	// ReasonNoBody: neither a text nor an HTML body.
	ReasonNoBody = "NO_BODY"
	// ReasonBodyTooLarge: the text and HTML bodies together are more than 256 KiB of UTF-8.
	ReasonBodyTooLarge = "BODY_TOO_LARGE"
	// ReasonInvalidBody: a body that is not valid UTF-8.
	ReasonInvalidBody = "INVALID_BODY"
	// ReasonSignedURL: a body carries an S3 presigned URL, which dies with the credentials that signed
	// it; a mail links to a route of the application (mail contract section 11).
	ReasonSignedURL = "SIGNED_URL"
	// ReasonInvalidReference: a reference that is empty or longer than 255 characters.
	ReasonInvalidReference = "INVALID_REFERENCE"
	// ReasonInvalidIdempotencyKey: an idempotency key that is blank or longer than 100 bytes of UTF-8.
	ReasonInvalidIdempotencyKey = "INVALID_IDEMPOTENCY_KEY"
	// ReasonInvalidExpiresAt: the zero time as expiresAt.
	ReasonInvalidExpiresAt = "INVALID_EXPIRES_AT"
)

// The limits of section 3.
const (
	maxRecipients     = 50
	maxAddressLength  = 254
	maxLocalPart      = 64
	maxNameLength     = 100
	maxSubjectLength  = 255
	maxBodyBytes      = 256 * 1024
	maxReferenceChars = 255
	maxIdempotencyKey = 100
)

// InvalidMessageError is a message that breaks the contract's section 3: Reason is one of the
// Reason constants, Message names the field and never its value.
type InvalidMessageError struct {
	Reason  string
	Message string
}

func (e *InvalidMessageError) Error() string { return "mail: " + e.Reason + ": " + e.Message }

func refuse(reason, format string, args ...any) *InvalidMessageError {
	return &InvalidMessageError{Reason: reason, Message: fmt.Sprintf(format, args...)}
}

// Address is a recipient or reply-to address and an optional display name.
type Address struct {
	Address string
	Name    string
}

type typeSpec struct {
	code, name, description string
	window                  time.Duration
	declared                atomic.Bool
}

// Type is a declared message type (mail contract section 2):
// {application}:{subdomain}:{aggregate}:{message}. Only [NewType] makes a non-zero one; a message of
// it can be built once it was given to [Declare].
type Type struct{ spec *typeSpec }

// newType makes a type; [NewType] is the public constructor.
func newType(code, name, description string, window time.Duration) Type {
	return Type{spec: &typeSpec{code: code, name: name, description: description, window: window}}
}

// markDeclared records that t was given to [Declare].
func markDeclared(t Type) {
	if t.spec != nil {
		t.spec.declared.Store(true)
	}
}

// IsZero reports whether t was not made by [NewType].
func (t Type) IsZero() bool { return t.spec == nil }

// Code returns {application}:{subdomain}:{aggregate}:{message}.
func (t Type) Code() string {
	if t.spec == nil {
		return ""
	}
	return t.spec.code
}

// Name returns the name shown on the operator's pages.
func (t Type) Name() string {
	if t.spec == nil {
		return ""
	}
	return t.spec.name
}

// Description returns the description shown on the operator's pages.
func (t Type) Description() string {
	if t.spec == nil {
		return ""
	}
	return t.spec.description
}

// RepeatWindow returns the declared repeat window: the default the platform starts from (an
// operator may change it there, and a later sync does not undo that).
func (t Type) RepeatWindow() time.Duration {
	if t.spec == nil {
		return 0
	}
	return t.spec.window
}

// Message is a checked mail (mail contract section 3). The zero Message is not a mail.
type Message struct {
	typ            Type
	to, cc, bcc    []Address
	sender         string
	replyTo        string
	subject        string
	text, html     string
	reference      string
	idempotencyKey string
	hasKey         bool
	expiresAt      time.Time
	hasExpiry      bool

	// set while the options are applied: an option given an empty value
	emptyReference, emptySender, emptyReplyTo bool
}

// Option sets a part of a message, for [New].
type Option func(*Message)

// To adds To recipients; a message needs at least one.
func To(addrs ...Address) Option {
	return func(m *Message) { m.to = append(m.to, addrs...) }
}

// Cc adds Cc recipients.
func Cc(addrs ...Address) Option {
	return func(m *Message) { m.cc = append(m.cc, addrs...) }
}

// Bcc adds Bcc recipients.
func Bcc(addrs ...Address) Option {
	return func(m *Message) { m.bcc = append(m.bcc, addrs...) }
}

// Sender names a sender identity the platform holds, by its code ([a-z][a-z0-9-]*). Without it the
// platform's default sender for the application and client sends the mail. An application never
// writes a From address.
func Sender(code string) Option {
	return func(m *Message) { m.sender, m.emptySender = code, code == "" }
}

// ReplyTo sets the reply-to address.
func ReplyTo(address string) Option {
	return func(m *Message) { m.replyTo, m.emptyReplyTo = address, address == "" }
}

// Subject sets the subject: 1 to 255 characters, no control character.
func Subject(s string) Option { return func(m *Message) { m.subject = s } }

// Text sets the plain-text body.
func Text(s string) Option { return func(m *Message) { m.text = s } }

// HTML sets the HTML body, rendered by the application.
func HTML(s string) Option { return func(m *Message) { m.html = s } }

// Reference says what the mail is about (order:ord_0ABCDEFGH01), 1 to 255 characters: the
// operator searches by it and the outcome events carry it back.
func Reference(s string) Option {
	return func(m *Message) { m.reference, m.emptyReference = s, s == "" }
}

// IdempotencyKey sets the key the platform refuses a second message by (DUPLICATE), within the
// application and client, for 7 days: not blank, at most 100 bytes.
func IdempotencyKey(k string) Option {
	return func(m *Message) { m.idempotencyKey = k; m.hasKey = true }
}

// ExpiresAt sets the instant after which the mail is not sent (a sign-in code that arrives late is
// worse than none). Take it from the injected clock.
func ExpiresAt(t time.Time) Option {
	return func(m *Message) { m.expiresAt, m.hasExpiry = t, true }
}

// New builds a message of a declared type and checks it (mail contract section 3), so a row the
// platform would refuse is never written. It returns an [*InvalidMessageError] for a type that was
// not given to [Declare], no To recipient, more than 50 recipients, an address outside the
// contract's rule (ASCII, one @, a dotted domain, at most 254 characters), a display name over 100
// characters, a line break in the subject, a display name, an address or the reference, a subject
// that is empty or over 255 characters, no body, bodies over 256 KiB together, a body that is not
// UTF-8 or carries an S3 presigned URL, a malformed sender code, reference or idempotency key, or
// the zero expiresAt.
func New(t Type, opts ...Option) (Message, error) {
	m := Message{typ: t}
	for _, o := range opts {
		if o != nil {
			o(&m)
		}
	}
	if err := m.check(); err != nil {
		return Message{}, err
	}
	m.emptyReference, m.emptySender, m.emptyReplyTo = false, false, false
	return m, nil
}

// IsZero reports whether m was not made by [New].
func (m Message) IsZero() bool { return m.typ.IsZero() }

// Type returns the message type.
func (m Message) Type() Type { return m.typ }

// To returns the To recipients.
func (m Message) To() []Address { return append([]Address(nil), m.to...) }

// Cc returns the Cc recipients.
func (m Message) Cc() []Address { return append([]Address(nil), m.cc...) }

// Bcc returns the Bcc recipients.
func (m Message) Bcc() []Address { return append([]Address(nil), m.bcc...) }

// Recipients returns the number of recipients in To, Cc and Bcc.
func (m Message) Recipients() int { return len(m.to) + len(m.cc) + len(m.bcc) }

// Sender returns the sender identity's code, "" for the default sender.
func (m Message) Sender() string { return m.sender }

// ReplyTo returns the reply-to address, "" for none.
func (m Message) ReplyTo() string { return m.replyTo }

// Subject returns the subject.
func (m Message) Subject() string { return m.subject }

// Text returns the plain-text body, "" for none.
func (m Message) Text() string { return m.text }

// HTML returns the HTML body, "" for none.
func (m Message) HTML() string { return m.html }

// Reference returns the reference, "" for none.
func (m Message) Reference() string { return m.reference }

// IdempotencyKey returns the idempotency key, "" for none.
func (m Message) IdempotencyKey() string { return m.idempotencyKey }

// ExpiresAt returns the instant after which the mail is not sent, and false when it has none.
func (m Message) ExpiresAt() (time.Time, bool) { return m.expiresAt, m.hasExpiry }

func (m *Message) check() error {
	if m.typ.IsZero() || !m.typ.spec.declared.Load() {
		return refuse(ReasonTypeNotDeclared, "the message type %q was not declared: give it to mail.Declare", m.typ.Code())
	}
	if len(m.to) == 0 {
		return refuse(ReasonNoRecipient, "a message needs at least one To recipient")
	}
	if n := m.Recipients(); n > maxRecipients {
		return refuse(ReasonTooManyRecipients, "%d recipients, more than %d", n, maxRecipients)
	}
	for _, list := range []struct {
		field string
		addrs []Address
	}{{"to", m.to}, {"cc", m.cc}, {"bcc", m.bcc}} {
		for i, a := range list.addrs {
			if err := checkRecipient(fmt.Sprintf("%s[%d]", list.field, i), a); err != nil {
				return err
			}
		}
	}
	if m.emptySender || (m.sender != "" && !isSenderCode(m.sender)) {
		return refuse(ReasonInvalidSender, "the sender code must match [a-z][a-z0-9-]*")
	}
	if m.emptyReplyTo {
		return refuse(ReasonInvalidAddress, "replyTo is empty")
	}
	if m.replyTo != "" {
		if err := checkAddress("replyTo", m.replyTo); err != nil {
			return err
		}
	}
	if err := checkSubject(m.subject); err != nil {
		return err
	}
	if err := checkBodies(m.text, m.html); err != nil {
		return err
	}
	if m.emptyReference || m.reference != "" {
		if err := checkReference(m.reference); err != nil {
			return err
		}
	}
	if m.hasKey {
		if strings.TrimSpace(m.idempotencyKey) == "" || len(m.idempotencyKey) > maxIdempotencyKey || !utf8.ValidString(m.idempotencyKey) {
			return refuse(ReasonInvalidIdempotencyKey, "the idempotency key must not be blank and is at most %d bytes of UTF-8", maxIdempotencyKey)
		}
	}
	if m.hasExpiry && m.expiresAt.IsZero() {
		return refuse(ReasonInvalidExpiresAt, "expiresAt must be an instant, not the zero time")
	}
	return nil
}

func hasLineBreak(s string) bool { return strings.ContainsAny(s, "\r\n") }

func hasControl(s string) bool {
	return strings.ContainsFunc(s, unicode.IsControl)
}

func checkRecipient(field string, a Address) error {
	if err := checkAddress(field, a.Address); err != nil {
		return err
	}
	if hasLineBreak(a.Name) {
		return refuse(ReasonHeaderInjection, "a line break in the display name of %s", field)
	}
	if !utf8.ValidString(a.Name) || utf8.RuneCountInString(a.Name) > maxNameLength || hasControl(a.Name) {
		return refuse(ReasonInvalidName, "the display name of %s is at most %d characters of UTF-8 with no control character", field, maxNameLength)
	}
	return nil
}

// checkAddress is the address rule of section 3: ASCII, at most 254 characters, one @, a local part
// of 1 to 64 characters, a domain with at least one dot and no empty label, no white space, no
// control character, none of <>()[],;:\".
func checkAddress(field, a string) error {
	if hasLineBreak(a) {
		return refuse(ReasonHeaderInjection, "a line break in the address of %s", field)
	}
	bad := func(why string) error { return refuse(ReasonInvalidAddress, "the address of %s %s", field, why) }
	if a == "" {
		return bad("is empty")
	}
	if len(a) > maxAddressLength {
		return bad(fmt.Sprintf("is longer than %d characters", maxAddressLength))
	}
	for i := range len(a) {
		c := a[i]
		switch {
		case c >= 0x80:
			return bad("is not ASCII")
		case c <= ' ' || c == 0x7f:
			return bad("has white space or a control character")
		case strings.IndexByte(`<>()[],;:\"`, c) >= 0:
			return bad(`has one of <>()[],;:\"`)
		}
	}
	at := strings.IndexByte(a, '@')
	if at < 0 || strings.Count(a, "@") != 1 {
		return bad("must have exactly one @")
	}
	local, domain := a[:at], a[at+1:]
	if local == "" || len(local) > maxLocalPart {
		return bad(fmt.Sprintf("must have a local part of 1 to %d characters", maxLocalPart))
	}
	if !strings.Contains(domain, ".") {
		return bad("must have a domain with at least one dot")
	}
	for label := range strings.SplitSeq(domain, ".") {
		if label == "" {
			return bad("has an empty domain label")
		}
	}
	return nil
}

func isSenderCode(s string) bool {
	for i := range len(s) {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z':
		case i > 0 && (c >= '0' && c <= '9' || c == '-'):
		default:
			return false
		}
	}
	return s != ""
}

func checkSubject(s string) error {
	if hasLineBreak(s) {
		return refuse(ReasonHeaderInjection, "a line break in the subject")
	}
	if s == "" || !utf8.ValidString(s) || utf8.RuneCountInString(s) > maxSubjectLength || hasControl(s) {
		return refuse(ReasonInvalidSubject, "the subject is 1 to %d characters of UTF-8 with no control character", maxSubjectLength)
	}
	return nil
}

// presignMarks are the query parameters of an S3 presigned URL (AWS signature version 4 and 2).
var presignMarks = []string{"x-amz-signature=", "x-amz-credential=", "awsaccesskeyid="}

func checkBodies(text, html string) error {
	if text == "" && html == "" {
		return refuse(ReasonNoBody, "a message needs a text or an HTML body")
	}
	if !utf8.ValidString(text) || !utf8.ValidString(html) {
		return refuse(ReasonInvalidBody, "a body is not valid UTF-8")
	}
	if n := len(text) + len(html); n > maxBodyBytes {
		return refuse(ReasonBodyTooLarge, "the bodies are %d bytes, more than %d", n, maxBodyBytes)
	}
	for _, body := range []string{text, html} {
		lower := strings.ToLower(body)
		for _, mark := range presignMarks {
			if strings.Contains(lower, mark) {
				return refuse(ReasonSignedURL, "a body carries a presigned object-store URL: link to a route of the application that redirects to a fresh one")
			}
		}
	}
	return nil
}

func checkReference(s string) error {
	if hasLineBreak(s) {
		return refuse(ReasonHeaderInjection, "a line break in the reference")
	}
	if s == "" || !utf8.ValidString(s) || utf8.RuneCountInString(s) > maxReferenceChars {
		return refuse(ReasonInvalidReference, "the reference is 1 to %d characters of UTF-8", maxReferenceChars)
	}
	return nil
}

// ErrExpired is what [Mails.SendAlone] returns, with a direct driver (smtp, custom), for a mail whose
// ExpiresAt has passed: the sender was not called and sending again cannot help. A dispatch job's
// handler tells it from a sender's error (errors.Is) and acknowledges the job instead of having it
// delivered again.
var ErrExpired = errors.New("mail: the mail has expired (ExpiresAt has passed); it was not sent")

// ErrZeroMessage is the error of sending the zero Message.
var ErrZeroMessage = errors.New("mail: the zero Message (use mail.New)")
