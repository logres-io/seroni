package mail

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json/v2"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	netmail "net/mail"
	"net/smtp"
	"net/textproto"
	"strconv"
	"strings"
	"time"

	"github.com/flowcatalyst/framework/go/trace"
)

type smtpConfig struct {
	host     string
	port     int
	from     string
	username string
	password string
	tlsMode  SMTPTLSMode
}

type outboxAddress struct {
	Address string `json:"address"`
	Name    string `json:"name"`
}

type outboxPayload struct {
	ID            string          `json:"id"`
	Type          string          `json:"type"`
	To            []outboxAddress `json:"to"`
	CC            []outboxAddress `json:"cc"`
	BCC           []outboxAddress `json:"bcc"`
	Sender        string          `json:"sender"`
	ReplyTo       string          `json:"replyTo"`
	Subject       string          `json:"subject"`
	Text          string          `json:"text"`
	HTML          string          `json:"html"`
	Reference     string          `json:"reference"`
	CorrelationID string          `json:"correlationId"`
	ClientCode    string          `json:"clientCode"`
	ExpiresAt     string          `json:"expiresAt"`
}

func hasCRLF(s string) bool {
	return strings.ContainsAny(s, "\r\n")
}

func parseEnvelopeAddress(raw string) (string, error) {
	a, err := netmail.ParseAddress(raw)
	if err != nil {
		return "", err
	}
	return a.Address, nil
}

// DeliverOutboxItem sends a MAIL outbox row's JSON payload via SMTP (standalone contract section 4).
// Called by outbox.Worker.ServeMail when mail.driver is smtp. Returns an error if mail.driver is
// not smtp, if the payload is malformed, or if the SMTP exchange fails.
//
// Recipient addresses and SMTP credentials are never logged or recorded on tracing spans.
func (m *Mails) DeliverOutboxItem(ctx context.Context, rawJSON string) error {
	if m == nil || m.driver != DriverSMTP || m.smtp == nil {
		return errors.New("mail: DeliverOutboxItem requires mail.driver=smtp")
	}
	var p outboxPayload
	if err := json.Unmarshal([]byte(rawJSON), &p); err != nil {
		return fmt.Errorf("mail: decode MAIL outbox payload: %w", err)
	}
	if len(p.To) == 0 {
		return errors.New("mail: MAIL outbox payload has no recipients")
	}
	if hasCRLF(p.Subject) || hasCRLF(p.ReplyTo) || hasCRLF(p.Sender) {
		return errors.New("mail: header field contains CR or LF")
	}
	ctx, span := trace.StartKind(ctx, trace.Client, "mail smtp",
		trace.String("fw.mail.type", p.Type),
		trace.String("fw.mail.id", p.ID))
	defer span.End()

	fromHeader := m.smtp.from
	envFrom, err := parseEnvelopeAddress(fromHeader)
	if err != nil {
		span.Fail(err)
		return fmt.Errorf("mail: invalid smtp from address: %w", err)
	}

	var rcpts []string
	collect := func(list []outboxAddress) error {
		for _, a := range list {
			if hasCRLF(a.Address) || hasCRLF(a.Name) {
				return errors.New("mail: recipient contains CR or LF")
			}
			addr, parseErr := parseEnvelopeAddress(a.Address)
			if parseErr != nil {
				return fmt.Errorf("mail: invalid recipient address: %w", parseErr)
			}
			rcpts = append(rcpts, addr)
		}
		return nil
	}
	if err := collect(p.To); err != nil {
		span.Fail(err)
		return err
	}
	if err := collect(p.CC); err != nil {
		span.Fail(err)
		return err
	}
	if err := collect(p.BCC); err != nil {
		span.Fail(err)
		return err
	}

	raw, err := buildMIMEMessage(fromHeader, p)
	if err != nil {
		span.Fail(err)
		return err
	}

	if err := sendSMTP(ctx, m.smtp, envFrom, rcpts, raw); err != nil {
		span.Fail(err)
		return err
	}
	m.log.InfoContext(ctx, "mail delivered via smtp",
		slog.String("mail_id", p.ID),
		slog.String("mail_type", p.Type),
		slog.Int("recipients", len(rcpts)))
	return nil
}

func formatHeaderAddresses(list []outboxAddress) string {
	parts := make([]string, len(list))
	for i, a := range list {
		addr := netmail.Address{Name: a.Name, Address: a.Address}
		parts[i] = addr.String()
	}
	return strings.Join(parts, ", ")
}

func buildMIMEMessage(fromHeader string, p outboxPayload) ([]byte, error) {
	var buf bytes.Buffer
	writeHeader := func(k, v string) {
		buf.WriteString(k)
		buf.WriteString(": ")
		buf.WriteString(v)
		buf.WriteString("\r\n")
	}
	writeHeader("From", fromHeader)
	writeHeader("To", formatHeaderAddresses(p.To))
	if len(p.CC) > 0 {
		writeHeader("Cc", formatHeaderAddresses(p.CC))
	}
	if p.ReplyTo != "" {
		writeHeader("Reply-To", p.ReplyTo)
	}
	writeHeader("Subject", mime.QEncoding.Encode("utf-8", p.Subject))
	writeHeader("MIME-Version", "1.0")

	switch {
	case p.Text != "" && p.HTML != "":
		mw := multipart.NewWriter(&buf)
		writeHeader("Content-Type", fmt.Sprintf("multipart/alternative; boundary=%q", mw.Boundary()))
		buf.WriteString("\r\n")
		if err := writeQPPart(mw, "text/plain; charset=utf-8", p.Text); err != nil {
			return nil, err
		}
		if err := writeQPPart(mw, "text/html; charset=utf-8", p.HTML); err != nil {
			return nil, err
		}
		if err := mw.Close(); err != nil {
			return nil, err
		}
	case p.HTML != "":
		writeHeader("Content-Type", "text/html; charset=utf-8")
		writeHeader("Content-Transfer-Encoding", "quoted-printable")
		buf.WriteString("\r\n")
		qw := quotedprintable.NewWriter(&buf)
		if _, err := qw.Write([]byte(p.HTML)); err != nil {
			return nil, err
		}
		if err := qw.Close(); err != nil {
			return nil, err
		}
	default:
		writeHeader("Content-Type", "text/plain; charset=utf-8")
		writeHeader("Content-Transfer-Encoding", "quoted-printable")
		buf.WriteString("\r\n")
		qw := quotedprintable.NewWriter(&buf)
		if _, err := qw.Write([]byte(p.Text)); err != nil {
			return nil, err
		}
		if err := qw.Close(); err != nil {
			return nil, err
		}
	}
	return buf.Bytes(), nil
}

func writeQPPart(mw *multipart.Writer, contentType, body string) error {
	h := textproto.MIMEHeader{}
	h.Set("Content-Type", contentType)
	h.Set("Content-Transfer-Encoding", "quoted-printable")
	part, err := mw.CreatePart(h)
	if err != nil {
		return err
	}
	qw := quotedprintable.NewWriter(part)
	if _, err := qw.Write([]byte(body)); err != nil {
		return err
	}
	return qw.Close()
}

func sendSMTP(ctx context.Context, cfg *smtpConfig, from string, to []string, msg []byte) error {
	addr := net.JoinHostPort(cfg.host, strconv.Itoa(cfg.port))
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	tlsCfg := &tls.Config{ServerName: cfg.host, MinVersion: tls.VersionTLS12}

	var conn net.Conn
	var err error
	if cfg.tlsMode == SMTPTLSImplicit {
		tlsDialer := &tls.Dialer{NetDialer: dialer, Config: tlsCfg}
		conn, err = tlsDialer.DialContext(ctx, "tcp", addr)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return fmt.Errorf("mail: smtp dial %s: %w", addr, err)
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	client, err := smtp.NewClient(conn, cfg.host)
	if err != nil {
		_ = conn.Close()
		return fmt.Errorf("mail: smtp client: %w", err)
	}
	defer func() { _ = client.Close() }()

	if cfg.tlsMode == SMTPTLSStartTLS {
		if ok, _ := client.Extension("STARTTLS"); !ok {
			return errors.New("mail: smtp server does not support STARTTLS")
		}
		if err := client.StartTLS(tlsCfg); err != nil {
			return fmt.Errorf("mail: smtp starttls: %w", err)
		}
	}

	if cfg.username != "" {
		auth := smtp.PlainAuth("", cfg.username, cfg.password, cfg.host)
		if err := client.Auth(auth); err != nil {
			return fmt.Errorf("mail: smtp auth: %w", err)
		}
	}

	if err := client.Mail(from); err != nil {
		return fmt.Errorf("mail: smtp MAIL FROM: %w", err)
	}
	for _, rcpt := range to {
		if err := client.Rcpt(rcpt); err != nil {
			return fmt.Errorf("mail: smtp RCPT TO: %w", err)
		}
	}
	wc, err := client.Data()
	if err != nil {
		return fmt.Errorf("mail: smtp DATA: %w", err)
	}
	if _, err := wc.Write(msg); err != nil {
		_ = wc.Close()
		return fmt.Errorf("mail: smtp write body: %w", err)
	}
	if err := wc.Close(); err != nil {
		return fmt.Errorf("mail: smtp finish body: %w", err)
	}
	if err := client.Quit(); err != nil {
		return fmt.Errorf("mail: smtp QUIT: %w", err)
	}
	return nil
}
