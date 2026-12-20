package mail

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
)

// ModuleID is the mail module's id and its configuration component.
const ModuleID = "mail"

// The repeat window's bounds and default (mail contract section 2).
const (
	DefaultRepeatWindow = 10 * time.Minute
	MaxRepeatWindow     = 24 * time.Hour
)

// TypeOption changes a type made by [NewType].
type TypeOption func(*typeOptions)

type typeOptions struct{ window time.Duration }

// RepeatWindow sets the type's repeat window (mail contract section 7.3): a delivery whose
// recipient, subject and bodies were sent within it is dropped as REPEAT by the platform. 0 turns
// the protection off (a sign-in code may legitimately repeat); at most 24 hours; default 10
// minutes. It is the default the platform starts from: an operator may change it there, either
// way, and a later sync does not undo that.
func RepeatWindow(d time.Duration) TypeOption { return func(o *typeOptions) { o.window = d } }

// NewType makes a message type: code is {application}:{subdomain}:{aggregate}:{message}, the
// grammar of an event type code, whose first segment is the application's code; name and
// description are for the operator's pages. Make it once, as a package-level value, and give it to
// [Declare]: a message of a type that was not declared is refused by [New]. A malformed type is
// reported by [Declared.Build].
func NewType(code, name, description string, opts ...TypeOption) Type {
	o := typeOptions{window: DefaultRepeatWindow}
	for _, f := range opts {
		if f != nil {
			f(&o)
		}
	}
	return newType(code, name, description, o.window)
}

// Declared is the mail module's declaration, from [Declare]: its setting and the application's
// message types.
type Declared struct {
	driver       config.Handle[Driver]
	smtpHost     config.Handle[string]
	smtpPort     config.Handle[int]
	smtpFrom     config.Handle[string]
	smtpUsername config.Handle[string]
	smtpPassword config.Handle[config.Secret]
	smtpTLS      config.Handle[SMTPTLSMode]
	types        []Type
}

// Declare declares the mail module (mail contract sections 2 and 6): the setting mail.driver, the
// mail.smtp.* settings for the built-in SMTP sender, the claim on the configuration component
// "mail", and every message type of the application. A type that is not given here cannot be sent.
// Declare it before Start; the types are checked by [Declared.Build].
func Declare(app *fw.App, types ...Type) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent(ModuleID)
	for _, t := range types {
		markDeclared(t)
	}
	return &Declared{
		driver: config.Declare(m, config.Enum("mail.driver",
			"How mail is sent: platform (a MAIL row of the outbox, sent by the platform; durable), smtp (sent by the service itself over SMTP once the use case commits; no outbox row, not durable), custom (sent by the Transport given to the module in code, mail.WithTransport; no outbox row, not durable), or log (nothing is sent, each message is logged; only when APP_ENV is local or test). Default: log when APP_ENV is local or test, otherwise platform.",
			DriverPlatform, DriverSMTP, DriverCustom, DriverLog)),
		smtpHost: config.Declare(m, config.String("mail.smtp.host",
			"SMTP server hostname when mail.driver is smtp.")),
		smtpPort: config.Declare(m, config.Int("mail.smtp.port",
			"SMTP server port when mail.driver is smtp (1 to 65535; default 587).").WithDefault(587)),
		smtpFrom: config.Declare(m, config.String("mail.smtp.from",
			"Sender address (envelope and From header) when mail.driver is smtp.")),
		smtpUsername: config.Declare(m, config.String("mail.smtp.username",
			"Optional SMTP AUTH username when mail.driver is smtp.")),
		smtpPassword: config.Declare(m, config.SecretValue("mail.smtp.password",
			"Optional SMTP AUTH password when mail.driver is smtp.")),
		smtpTLS: config.Declare(m, config.Enum("mail.smtp.tls",
			"TLS mode for mail.driver=smtp: starttls (default), tls (implicit TLS), or none (local/test only).",
			SMTPTLSStartTLS, SMTPTLSImplicit, SMTPTLSNone).WithDefault(SMTPTLSStartTLS)),
		types: slices.Clone(types),
	}
}

// Types returns the declared message types, in the order given, for the definition sync
// (logres.WithMail).
func (d *Declared) Types() []Type { return slices.Clone(d.types) }

// BuildOption sets what [Declared.Build] checks against.
type BuildOption func(*buildOptions)

type buildOptions struct {
	app    string
	sender Transport
}

// Application sets the application code, the first segment of every type's code. Default: the
// application's name.
func Application(code fw.ApplicationCode) BuildOption {
	return func(o *buildOptions) { o.app = code.String() }
}

// WithTransport gives the module the [Transport] that mail.driver=custom sends through. It is
// required with that driver and refused with any other (a start-up problem either way). Nothing
// is sent twice or kept: a sender error is the sender's, see [Mails.Mail] and [Mails.SendAlone].
func WithTransport(s Transport) BuildOption {
	return func(o *buildOptions) { o.sender = s }
}

// Mails is the built mail module: the plan step of a use case's mail ([Mails.Mail]) and sending
// outside a use case ([Mails.Send], [Mails.SendAlone]).
type Mails struct {
	driver   Driver
	sender   Transport // the direct drivers' sender: the SMTP one or the custom one; nil otherwise
	ids      *fw.Ids
	log      *slog.Logger
	count    *metrics.Counter
	failures *metrics.Counter
	clock    fw.Clock
	outbox   *usecase.OutboxWriter
	db       *database.DB
	types    []Type
	declared map[*typeSpec]bool
}

// Build builds the module. outbox is the outbox module's declaration and db the default database
// instance: both are required with mail.driver=platform (the MAIL rows go to outbox_messages) and
// unused with the other drivers, which write no outbox row. Every problem is reported at once as a *fw.StartupError: a malformed type code
// (not four lowercase segments [a-z][a-z0-9-]*), a code whose first segment is not the
// application's code, two types with one code, a blank name, a repeat window outside 0 to 24
// hours, the log driver outside APP_ENV local and test, the platform driver without the
// outbox, the custom driver without a sender ([WithTransport]) and a sender with any other driver.
//
// The platform driver writes rows the platform sends once its half of the mail contract exists
// (POST /api/mail/batch); until then they wait in the outbox.
func (d *Declared) Build(ctx context.Context, b *fw.Boot, outbox *usecase.Declared, db *database.DB, opts ...BuildOption) (*Mails, error) {
	o := buildOptions{app: b.AppName()}
	for _, f := range opts {
		if f != nil {
			f(&o)
		}
	}
	var problems []fw.Problem
	bad := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	if d == nil {
		bad("", "mail.Build called with a nil *Declared; call mail.Declare(app, types...) before Start")
		return nil, &fw.StartupError{Problems: problems}
	}
	seen := map[string]bool{}
	for _, t := range d.types {
		if msg := typeProblem(t, o.app); msg != "" {
			bad(strings.TrimSpace("type "+t.Code()), msg)
			continue
		}
		if seen[t.Code()] {
			bad("type "+t.Code(), "two message types have the code '"+t.Code()+"'")
		}
		seen[t.Code()] = true
	}
	env := b.Environment()
	local := env == "local" || env == "test"
	driver, set := d.driver.Lookup(b)
	if !set {
		driver = DriverPlatform
		if local {
			driver = DriverLog
		}
	}
	switch {
	case driver == DriverLog && !local:
		bad("mail.driver", fmt.Sprintf("log is allowed only when APP_ENV is local or test (it is '%s'): a deployed service must not print mail to its log and send nothing", env))
	case driver == DriverPlatform && (outbox == nil || db == nil):
		bad("mail.driver", "platform writes MAIL rows to the outbox: mail.Build needs the outbox declaration (usecase.Declare) and the default database instance")
	}
	if driver == DriverCustom && o.sender == nil {
		bad("mail.driver", "custom needs a sender: give one with mail.WithTransport when the module is built")
	}
	if driver != DriverCustom && o.sender != nil {
		bad("mail.driver", fmt.Sprintf("a sender was given with mail.WithTransport, but mail.driver is %s: a sender is used only with custom", driver))
	}
	var sender Transport
	if driver == DriverCustom {
		sender = o.sender
	}
	if driver == DriverSMTP {
		rawHost, _ := d.smtpHost.Lookup(b)
		host := strings.TrimSpace(rawHost)
		port := d.smtpPort.Get(b)
		rawFrom, _ := d.smtpFrom.Lookup(b)
		from := strings.TrimSpace(rawFrom)
		tlsMode := d.smtpTLS.Get(b)
		if host == "" {
			bad("mail.smtp.host", "required when mail.driver is smtp")
		}
		if port < 1 || port > 65535 {
			bad("mail.smtp.port", fmt.Sprintf("must be 1 to 65535 (got %d)", port))
		}
		if from == "" {
			bad("mail.smtp.from", "required when mail.driver is smtp")
		} else if hasCRLF(from) {
			bad("mail.smtp.from", "must not contain CR or LF characters")
		} else if _, err := parseEnvelopeAddress(from); err != nil {
			bad("mail.smtp.from", "must be a valid email address: "+err.Error())
		}
		if tlsMode == SMTPTLSNone && !local {
			bad("mail.smtp.tls", fmt.Sprintf("none is allowed only when APP_ENV is local or test (it is '%s')", env))
		}
		rawUser, _ := d.smtpUsername.Lookup(b)
		user := strings.TrimSpace(rawUser)
		pass, _ := d.smtpPassword.Lookup(b)
		sender = smtpSender{cfg: &smtpConfig{
			host:     host,
			port:     port,
			from:     from,
			username: user,
			password: pass.Reveal(),
			tlsMode:  tlsMode,
		}}
	}
	count, err := b.Metrics().Counter("fw_mail_messages_total", "Mails handed to the sender or written to the outbox, by message type (the log driver counts too).", "type")
	if err != nil {
		bad("", err.Error())
	}
	failures, err := b.Metrics().Counter("fw_mail_send_failures_total", "Mails the sender of a direct driver (smtp, custom) failed to send after the use case committed, by message type.", "type")
	if err != nil {
		bad("", err.Error())
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	log := b.Logger(ModuleID)
	if driver == DriverLog {
		log.InfoContext(ctx, "mail: mail.driver is log: no mail is sent, each message is logged")
	}
	declared := make(map[*typeSpec]bool, len(d.types))
	for _, t := range d.types {
		if t.spec != nil {
			declared[t.spec] = true
		}
	}
	return &Mails{
		driver:   driver,
		sender:   sender,
		ids:      b.Ids(),
		log:      log,
		count:    count,
		failures: failures,
		clock:    b.Clock(),
		outbox:   usecase.NewOutboxWriter(b.Ids(), b.Clock()),
		db:       db,
		types:    slices.Clone(d.types),
		declared: declared,
	}, nil
}

// typeProblem is what is wrong with a declared type, "" for nothing.
func typeProblem(t Type, app string) string {
	if t.IsZero() {
		return "the zero Type: make a type with mail.NewType"
	}
	parsed, err := event.ParseType(t.Code())
	switch {
	case err != nil:
		return "the code must be {application}:{subdomain}:{aggregate}:{message}, four segments matching [a-z][a-z0-9-]*"
	case parsed.Application() != app:
		return "the code must start with the application's code '" + app + "'"
	case strings.TrimSpace(t.Name()) == "":
		return "the name is blank"
	case t.RepeatWindow() < 0 || t.RepeatWindow() > MaxRepeatWindow:
		return "the repeat window must be 0 (off) to 24h"
	}
	return ""
}

// Driver returns the configured driver.
func (m *Mails) Driver() Driver { return m.driver }

// Types returns the declared message types, for the definition sync (logres.WithMail).
func (m *Mails) Types() []Type { return slices.Clone(m.types) }

func (m *Mails) checkDeclared(msg Message) error {
	if m == nil {
		return errors.New("mail: nil *Mails")
	}
	if msg.IsZero() {
		return ErrZeroMessage
	}
	if !m.declared[msg.typ.spec] {
		return refuse(ReasonTypeNotDeclared, "the message type %q was not declared on this application: give it to mail.Declare", msg.typ.Code())
	}
	return nil
}

// direct reports whether the driver sends the mail itself (smtp, custom) instead of writing a row.
func (m *Mails) direct() bool { return m.sender != nil }

// Mail returns the plan step that sends msg with the use case's change (mail contract section 4),
// for cx's client: add it to the plan with the other steps, usecase.NewPlan(event, ..., step).
//
// With the platform driver it writes the MAIL row in the run's transaction (usecase.ItemStep), so
// the platform sends the mail only if the change commits. With the log driver it writes nothing.
// With the smtp and custom drivers it writes nothing either, and the sender is called once the run
// has committed (usecase.AfterCommit): never for an attempt a conflict discarded, never for a run
// that failed. A sender error cannot fail the use case, which has committed: it is logged at ERROR
// (the message id, type and reference; never a recipient) and counted in
// fw_mail_send_failures_total{type}. A direct driver is not durable: a crash between the commit and
// the send, or a provider outage, loses the mail. For a mail that must not be lost, write a
// dispatch job in the use case and call [Mails.SendAlone] from its handler, or use the platform
// driver.
//
// The send is awaited: Run returns once the sender has answered or failed, bounded by the sender's
// own timeout (the built-in SMTP sender keeps its own). It is never started in the background. A
// mail whose ExpiresAt has passed when the run commits is not sent: one WARN line (id, type,
// reference), not counted as a failure.
//
// In a joined run (Defined.RunJoined) the after-commit step runs when the run's savepoint is
// released, and the caller's transaction can still roll back: with a direct driver the mail can be
// sent for a change that is then undone. With a direct driver do not send from a joined run whose
// caller may roll back; use the platform driver, or [Mails.SendAlone] after the caller's commit.
//
// Either way a mail that was written or handed to the sender is counted (fw_mail_messages_total{type})
// and logged once the run commits: never for an attempt a conflict discarded, never for a run that
// failed.
//
// The message id is made here, so call Mail in Execute, once per mail: a retried attempt runs
// Execute again and gets a new id for a row of its own. Correlate outcomes by [Reference], not by
// the id. The error is fw.ErrZeroContext or [ErrZeroMessage].
func (m *Mails) Mail(cx fw.Context, msg Message) (usecase.Step, error) {
	if cx.IsZero() {
		return nil, fw.ErrZeroContext
	}
	if err := m.checkDeclared(msg); err != nil {
		return nil, err
	}
	id := m.ids.Generate()
	if m.direct() {
		return usecase.AfterCommit(func(ctx context.Context) {
			err := m.deliver(ctx, cx, id, msg)
			if errors.Is(err, ErrExpired) {
				m.log.WarnContext(ctx, "mail not sent: it expired before the sender was called",
					slog.String("mail_id", id), slog.String("mail_type", msg.typ.Code()), slog.String("reference", msg.reference))
				return
			}
			if err != nil {
				m.failures.With(msg.typ.Code()).Inc()
				m.log.ErrorContext(ctx, "mail not sent: the sender failed after the use case committed",
					slog.String("mail_id", id), slog.String("mail_type", msg.typ.Code()),
					slog.String("reference", msg.reference), slog.String("error", scrub(err, msg)))
				return
			}
			line, attrs := m.counted(cx, id, msg)
			m.log.InfoContext(ctx, line, attrs...)
		}), nil
	}
	report := usecase.AfterCommit(func(ctx context.Context) {
		line, attrs := m.counted(cx, id, msg)
		m.log.InfoContext(ctx, line, attrs...)
	})
	if m.driver == DriverLog {
		return report, nil
	}
	return usecase.Steps(usecase.ItemStep(m.item(cx, id, msg), nil), report), nil
}

// deliver hands msg to the direct driver's sender, as the document a MAIL row would carry.
// An expired mail is not sent: the error is [ErrExpired] and the sender is not called.
func (m *Mails) deliver(ctx context.Context, cx fw.Context, id string, msg Message) error {
	if msg.hasExpiry && !m.clock.Now().Before(msg.expiresAt) {
		return ErrExpired
	}
	ctx, span := trace.Start(ctx, "mail send",
		trace.String("fw.mail.type", msg.typ.Code()),
		trace.String("fw.mail.driver", string(m.driver)))
	defer span.End()
	var doc Document
	if err := json.Unmarshal([]byte(Item(cx, id, msg)), &doc); err != nil {
		span.Fail(err)
		return fmt.Errorf("mail: decode the mail item: %w", err)
	}
	if err := m.sender.Send(ctx, doc); err != nil {
		span.Fail(err)
		return err
	}
	return nil
}

// scrub is err's text with every recipient address of msg replaced, for a log line: a sender's or
// a server's error may echo an address.
func scrub(err error, msg Message) string {
	text := err.Error()
	for _, list := range [][]Address{msg.to, msg.cc, msg.bcc} {
		for _, a := range list {
			if a.Address != "" {
				text = strings.ReplaceAll(text, a.Address, "<recipient>")
			}
		}
	}
	return text
}

func (m *Mails) item(cx fw.Context, id string, msg Message) usecase.OutboxItem {
	return usecase.OutboxItem{Type: usecase.OutboxMail, ID: id, Payload: Item(cx, id, msg)}
}

// Send writes a mail in tx, the transaction a framework helper handed the caller's work
// (logres.Once, a workflow state, a long run's step; mail contract section 4), for cx's client:
// with the platform driver a MAIL row, sent by the platform only if tx commits. For a receiver that
// only notifies; a use case adds [Mails.Mail]'s step to its plan instead. It is counted and logged
// when it is written, since the module cannot see the caller's commit. The error is
// fw.ErrZeroContext, [ErrZeroMessage], or the database's.
//
// With the smtp and custom drivers Send is refused with an error that names the alternatives: the
// module cannot see the caller's commit and must not send a mail for a transaction that rolls
// back. Use [Mails.Mail] in a use case (sent after the commit), [Mails.SendAlone] from a dispatch
// job's handler (durable), or the platform driver.
func (m *Mails) Send(ctx context.Context, tx *database.Tx, cx fw.Context, msg Message) error {
	if cx.IsZero() {
		return fw.ErrZeroContext
	}
	if err := m.checkDeclared(msg); err != nil {
		return err
	}
	if m.direct() {
		return fmt.Errorf("mail: Send in a transaction the caller owns is refused with mail.driver=%s: the module cannot see the caller's commit and must not send a mail for a transaction that rolls back; use Mails.Mail in a use case (sent once it commits), Mails.SendAlone from a dispatch job's handler (durable: the job is delivered again if it fails), or mail.driver=platform", m.driver)
	}
	if tx == nil {
		return errors.New("mail: Send needs the caller's transaction (use SendAlone for one of its own)")
	}
	ctx, span := trace.Start(ctx, "mail send",
		trace.String("fw.mail.type", msg.typ.Code()),
		trace.String("fw.mail.driver", string(m.driver)))
	defer span.End()
	id := m.ids.Generate()
	if m.driver == DriverPlatform {
		if err := m.outbox.WriteItem(ctx, tx, cx, m.item(cx, id, msg)); err != nil {
			span.Fail(err)
			return err
		}
	}
	line, attrs := m.counted(cx, id, msg)
	m.log.InfoContext(ctx, line, attrs...)
	return nil
}

// SendAlone sends a mail on its own, with no use case and no transaction of the caller's.
//
// With the platform driver it is [Mails.Send] in a transaction of its own on the default database
// instance, counted and logged once that commits. With the log driver nothing is written. With the
// smtp and custom drivers the sender is called at once and its error is returned (a mail whose
// ExpiresAt has passed is not sent: the error is [ErrExpired], which a job's handler acknowledges
// instead of having the job delivered again) (counted in
// fw_mail_send_failures_total{type}, but not logged: the caller has the error). This is the call for a durable mail from a
// direct driver: write a dispatch job in the use case, and call SendAlone from the job's handler;
// the handler returns the error and the job is delivered again. The mail is sent again with it, so
// make the mail's effect harmless to repeat (an idempotency key, a repeat window).
func (m *Mails) SendAlone(ctx context.Context, cx fw.Context, msg Message) error {
	if cx.IsZero() {
		return fw.ErrZeroContext
	}
	if err := m.checkDeclared(msg); err != nil {
		return err
	}
	id := m.ids.Generate()
	if m.direct() {
		if err := m.deliver(ctx, cx, id, msg); err != nil {
			if !errors.Is(err, ErrExpired) {
				m.failures.With(msg.typ.Code()).Inc()
			}
			return err
		}
		line, attrs := m.counted(cx, id, msg)
		m.log.InfoContext(ctx, line, attrs...)
		return nil
	}
	ctx, span := trace.Start(ctx, "mail send",
		trace.String("fw.mail.type", msg.typ.Code()),
		trace.String("fw.mail.driver", string(m.driver)))
	defer span.End()
	if m.driver == DriverPlatform {
		err := pgx.BeginTxFunc(ctx, m.db.Pool(), pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
			return m.outbox.WriteItem(ctx, dbtx.New(tx), cx, m.item(cx, id, msg))
		})
		if err != nil {
			span.Fail(err)
			return err
		}
	}
	line, attrs := m.counted(cx, id, msg)
	m.log.InfoContext(ctx, line, attrs...)
	return nil
}

// counted counts a mail (fw_mail_messages_total{type}) and returns its one INFO line: the id, type,
// client and recipient count with the platform and direct drivers (never an address, the subject or
// a body), and the whole message but the HTML body with the log driver (mail contract sections 6
// and 10).
func (m *Mails) counted(cx fw.Context, id string, msg Message) (string, []any) {
	code := msg.typ.Code()
	m.count.With(code).Inc()
	attrs := []any{slog.String("mail_id", id), slog.String("mail_type", code), slog.String("client", cx.Client().String())}
	if m.direct() {
		return "mail sent", append(attrs, slog.Int("recipients", msg.Recipients()))
	}
	if m.driver != DriverLog {
		return "mail written to the outbox", append(attrs, slog.Int("recipients", msg.Recipients()))
	}
	attrs = append(attrs, slog.String("to", addressList(msg.to)))
	if len(msg.cc) > 0 {
		attrs = append(attrs, slog.String("cc", addressList(msg.cc)))
	}
	if len(msg.bcc) > 0 {
		attrs = append(attrs, slog.String("bcc", addressList(msg.bcc)))
	}
	attrs = append(attrs, slog.String("subject", msg.subject), slog.String("text", msg.text), slog.Int("html_bytes", len(msg.html)))
	return "mail not sent (mail.driver=log)", attrs
}

func addressList(list []Address) string {
	parts := make([]string, len(list))
	for i, a := range list {
		parts[i] = a.Address
	}
	return strings.Join(parts, ", ")
}
