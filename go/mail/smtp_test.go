package mail_test

import (
	"bufio"
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"testing"

	"github.com/flowcatalyst/framework/go/fw"
	"github.com/flowcatalyst/framework/go/mail"
)

type fakeSMTPServer struct {
	addr     string
	mu       sync.Mutex
	from     string
	rcpts    []string
	data     string
	listener net.Listener
}

func startFakeSMTP(t *testing.T) *fakeSMTPServer {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &fakeSMTPServer{addr: ln.Addr().String(), listener: ln}
	go func() {
		for {
			c, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			go s.handle(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	return s
}

func (s *fakeSMTPServer) handle(c net.Conn) {
	defer func() { _ = c.Close() }()
	w := bufio.NewWriter(c)
	r := bufio.NewReader(c)
	send := func(line string) {
		_, _ = w.WriteString(line + "\r\n")
		_ = w.Flush()
	}
	send("220 fake.local ESMTP")
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "EHLO"), strings.HasPrefix(upper, "HELO"):
			send("250-fake.local")
			send("250 SIZE 10485760")
		case strings.HasPrefix(upper, "MAIL FROM:"):
			s.mu.Lock()
			s.from = strings.TrimSpace(line[len("MAIL FROM:"):])
			s.mu.Unlock()
			send("250 OK")
		case strings.HasPrefix(upper, "RCPT TO:"):
			s.mu.Lock()
			s.rcpts = append(s.rcpts, strings.TrimSpace(line[len("RCPT TO:"):]))
			s.mu.Unlock()
			send("250 OK")
		case upper == "DATA":
			send("354 End data with <CR><LF>.<CR><LF>")
			var body strings.Builder
			for {
				dl, derr := r.ReadString('\n')
				if derr != nil {
					return
				}
				if dl == ".\r\n" || dl == ".\n" {
					break
				}
				body.WriteString(dl)
			}
			s.mu.Lock()
			s.data = body.String()
			s.mu.Unlock()
			send("250 OK")
		case upper == "QUIT":
			send("221 Bye")
			return
		default:
			send("250 OK")
		}
	}
}

func TestSMTPDriverValidationAndDelivery(t *testing.T) {
	t.Parallel()
	srv := startFakeSMTP(t)
	host, portStr, err := net.SplitHostPort(srv.addr)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("tls_none_refused_in_production", func(t *testing.T) {
		_, err := tryRig(t, rigConfig{
			types: []mail.Type{InvoiceIssued},
			env: map[string]string{
				"APP_ENV":        "production",
				"MAIL_DRIVER":    "smtp",
				"MAIL_SMTP_HOST": host,
				"MAIL_SMTP_PORT": portStr,
				"MAIL_SMTP_FROM": "Orders <noreply@orders.example>",
				"MAIL_SMTP_TLS":  "none",
			},
		})
		if _, ok := errors.AsType[*fw.StartupError](err); !ok {
			t.Fatalf("expected StartupError, got %v", err)
		}
	})

	t.Run("writes_outbox_and_delivers_smtp", func(t *testing.T) {
		r := newRig(t, rigConfig{
			types: []mail.Type{InvoiceIssued},
			env: map[string]string{
				"APP_ENV":        "test",
				"MAIL_DRIVER":    "smtp",
				"MAIL_SMTP_HOST": host,
				"MAIL_SMTP_PORT": portStr,
				"MAIL_SMTP_FROM": "Orders <noreply@orders.example>",
				"MAIL_SMTP_TLS":  "none",
			},
		})
		if r.mails.Driver() != mail.DriverSMTP {
			t.Fatalf("driver = %q, want smtp", r.mails.Driver())
		}

		cx, err := fw.NewContext(acme, fw.MustCorrelationID("corr-1"))
		if err != nil {
			t.Fatal(err)
		}
		msg, err := mail.New(InvoiceIssued,
			mail.To(mail.Named("ada@example.com", "Ada")),
			mail.Subject("Invoice 1001"),
			mail.Text("Hello Ada!"),
			mail.HTML("<p>Hello <b>Ada</b>!</p>"),
		)
		if err != nil {
			t.Fatal(err)
		}
		if err := r.mails.SendAlone(context.Background(), cx, msg); err != nil {
			t.Fatal(err)
		}

		var payload string
		if err := r.db.Pool().QueryRow(context.Background(),
			`SELECT payload FROM outbox_messages WHERE type = 'MAIL' ORDER BY created_at DESC LIMIT 1`).Scan(&payload); err != nil {
			t.Fatalf("read MAIL outbox row: %v", err)
		}
		if err := r.mails.DeliverOutboxItem(context.Background(), payload); err != nil {
			t.Fatalf("DeliverOutboxItem: %v", err)
		}

		srv.mu.Lock()
		defer srv.mu.Unlock()
		if srv.from != "<noreply@orders.example>" {
			t.Errorf("MAIL FROM = %q, want <noreply@orders.example>", srv.from)
		}
		if len(srv.rcpts) != 1 || srv.rcpts[0] != "<ada@example.com>" {
			t.Errorf("RCPT TO = %v, want [<ada@example.com>]", srv.rcpts)
		}
		if !strings.Contains(srv.data, "Subject: Invoice 1001") {
			t.Errorf("missing subject in SMTP body:\n%s", srv.data)
		}
		if !strings.Contains(srv.data, "Hello Ada!") || !strings.Contains(srv.data, "<b>Ada</b>") {
			t.Errorf("missing multipart text/html bodies:\n%s", srv.data)
		}
		// Security invariant: recipient address must not appear in logs.
		if strings.Contains(r.logs.String(), "ada@example.com") {
			t.Errorf("recipient address leaked into logs:\n%s", r.logs.String())
		}
	})
}
