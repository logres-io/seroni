package mail_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/usecase"
)

// recorder is a custom sender that keeps what it was given and fails with err when set.
type recorder struct {
	mu   sync.Mutex
	docs []mail.Document
	err  error
}

func (s *recorder) Send(_ context.Context, doc mail.Document) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.docs = append(s.docs, doc)
	return s.err
}

func (s *recorder) calls() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.docs)
}

func customRig(t *testing.T, s mail.Transport) *rig {
	t.Helper()
	return newRig(t, rigConfig{env: map[string]string{"MAIL_DRIVER": "custom"}, buildOpts: []mail.BuildOption{mail.WithTransport(s)}})
}

func TestACustomSenderIsCalledOnceWhenTheRunHasCommittedAndNoRowIsWritten(t *testing.T) {
	t.Parallel()
	s := &recorder{}
	r := customRig(t, s)
	during := -1
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		step := r.mailStep(cx, invoiceMail(t))
		during = s.calls()
		return plan(step), nil
	})
	if _, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_7"}); err != nil {
		t.Fatal(err)
	}
	if during != 0 {
		t.Errorf("the sender was called %d times while the use case ran", during)
	}
	if s.calls() != 1 {
		t.Fatalf("the sender was called %d times, want 1", s.calls())
	}
	doc := s.docs[0]
	if doc.Type != InvoiceIssued.Code() || doc.Subject != "Invoice INV-7" || doc.Reference != "invoice:inv_7" || doc.ClientCode != "acme" ||
		len(doc.To) != 1 || doc.To[0].Address != "zoe@example.com" || doc.ID == "" {
		t.Errorf("document %+v", doc)
	}
	if slices.Contains(r.rowTypes(), "MAIL") {
		t.Errorf("rows %v: a custom driver writes no MAIL row", r.rowTypes())
	}
	if r.count(InvoiceIssued) != 1 || r.failures(InvoiceIssued) != 0 {
		t.Errorf("counted %v, failed %v", r.count(InvoiceIssued), r.failures(InvoiceIssued))
	}
	logs := r.logs.String()
	mustContain(t, logs, "mail sent", "mail_id="+doc.ID, "recipients=1")
	if strings.Contains(logs, "zoe@example.com") {
		t.Errorf("the log holds the recipient:\n%s", logs)
	}
}

func TestACustomSenderIsNotCalledForARunThatFailed(t *testing.T) {
	t.Parallel()
	s := &recorder{}
	r := customRig(t, s)
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		return plan(r.mailStep(cx, invoiceMail(t))), nil
	})
	if _, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_8", badAudit: true}); err == nil {
		t.Fatal("the run did not fail")
	}
	if s.calls() != 0 || r.count(InvoiceIssued) != 0 {
		t.Errorf("sender called %d times, counted %v, after a failed run", s.calls(), r.count(InvoiceIssued))
	}
}

func TestASenderErrorDoesNotFailTheUseCaseAndIsLoggedAndCounted(t *testing.T) {
	t.Parallel()
	s := &recorder{err: errors.New("provider down while sending to zoe@example.com")}
	r := customRig(t, s)
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		return plan(r.mailStep(cx, invoiceMail(t))), nil
	})
	if _, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_9"}); err != nil {
		t.Fatalf("a sender error failed the committed use case: %v", err)
	}
	if r.failures(InvoiceIssued) != 1 || r.count(InvoiceIssued) != 0 {
		t.Errorf("failures %v, counted %v, want 1 and 0", r.failures(InvoiceIssued), r.count(InvoiceIssued))
	}
	logs := r.logs.String()
	mustContain(t, logs, "level=ERROR", "mail_id="+s.docs[0].ID, "mail_type="+InvoiceIssued.Code(), "reference=invoice:inv_7", "provider down")
	if strings.Contains(logs, "zoe@example.com") {
		t.Errorf("the ERROR line holds the recipient:\n%s", logs)
	}
}

func TestSendInACallersTransactionIsRefusedByTheDirectDrivers(t *testing.T) {
	t.Parallel()
	s := &recorder{}
	r := customRig(t, s)
	err := r.mails.Send(t.Context(), nil, fw.ContextFor(acme), invoiceMail(t))
	if err == nil {
		t.Fatal("Send was accepted")
	}
	mustContain(t, err.Error(), "refused", "Mails.Mail", "Mails.SendAlone", "mail.driver=platform")
	if s.calls() != 0 {
		t.Errorf("the sender was called %d times", s.calls())
	}
}

func TestSendAloneCallsTheSenderAtOnceAndReturnsItsError(t *testing.T) {
	t.Parallel()
	s := &recorder{}
	r := customRig(t, s)
	if err := r.mails.SendAlone(t.Context(), fw.ContextFor(acme), invoiceMail(t)); err != nil {
		t.Fatal(err)
	}
	if s.calls() != 1 || r.count(InvoiceIssued) != 1 {
		t.Errorf("calls %d, counted %v, want 1 each", s.calls(), r.count(InvoiceIssued))
	}
	boom := errors.New("provider down")
	s.err = boom
	if err := r.mails.SendAlone(t.Context(), fw.ContextFor(acme), invoiceMail(t)); !errors.Is(err, boom) {
		t.Errorf("error %v, want the sender's", err)
	}
	if r.count(InvoiceIssued) != 1 {
		t.Errorf("a mail the sender refused was counted: %v", r.count(InvoiceIssued))
	}
	if slices.Contains(r.rowTypes(), "MAIL") {
		t.Errorf("rows %v: SendAlone wrote a MAIL row", r.rowTypes())
	}
}

func TestTheCustomDriverNeedsASenderAndASenderNeedsTheCustomDriver(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		cfg  rigConfig
		want string
	}{
		"custom without a sender":   {rigConfig{env: map[string]string{"MAIL_DRIVER": "custom"}}, "custom needs a sender"},
		"a sender with platform":    {rigConfig{buildOpts: []mail.BuildOption{mail.WithTransport(&recorder{})}}, "a sender is used only with custom"},
		"a sender with the log one": {rigConfig{env: map[string]string{"MAIL_DRIVER": "log"}, buildOpts: []mail.BuildOption{mail.WithTransport(&recorder{})}}, "a sender is used only with custom"},
	} {
		_, err := tryRig(t, c.cfg)
		if _, ok := errors.AsType[*fw.StartupError](err); !ok {
			t.Errorf("%s: error %v, want a *fw.StartupError", name, err)
			continue
		}
		mustContain(t, err.Error(), c.want)
	}
}

func TestTheCustomDriverIsAllowedInProduction(t *testing.T) {
	t.Parallel()
	newRig(t, rigConfig{env: map[string]string{"APP_ENV": "production", "MAIL_DRIVER": "custom"}, buildOpts: []mail.BuildOption{mail.WithTransport(&recorder{})}})
}

// slow is a custom sender that answers after a delay and records when it did.
type slow struct {
	delay    time.Duration
	answered atomic.Bool
}

func (s *slow) Send(context.Context, mail.Document) error {
	time.Sleep(s.delay)
	s.answered.Store(true)
	return nil
}

func TestTheRunReturnsOnlyAfterTheSenderHasAnswered(t *testing.T) {
	t.Parallel()
	s := &slow{delay: 300 * time.Millisecond}
	r := customRig(t, s)
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		return plan(r.mailStep(cx, invoiceMail(t))), nil
	})
	if _, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_10"}); err != nil {
		t.Fatal(err)
	}
	if !s.answered.Load() {
		t.Error("Run returned before the sender answered: the send was started in the background")
	}
}

func TestAnExpiredMailReachesNoSenderAndSendAlonesAnswerIsErrExpired(t *testing.T) {
	t.Parallel()
	s := &recorder{}
	r := customRig(t, s)
	expired := invoiceMail(t, mail.ExpiresAt(begin.Add(time.Hour)))
	r.boot.Clock().(*fwtest.Clock).Advance(2 * time.Hour)
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		return plan(r.mailStep(cx, expired)), nil
	})
	if _, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_11"}); err != nil {
		t.Fatal(err)
	}
	if err := r.mails.SendAlone(t.Context(), fw.ContextFor(acme), expired); !errors.Is(err, mail.ErrExpired) {
		t.Errorf("SendAlone error %v, want ErrExpired", err)
	}
	if s.calls() != 0 {
		t.Errorf("the sender was called %d times for an expired mail", s.calls())
	}
	logs := r.logs.String()
	mustContain(t, logs, "level=WARN", "expired", "reference=invoice:inv_7")
	if r.failures(InvoiceIssued) != 0 || r.count(InvoiceIssued) != 0 {
		t.Errorf("an expired mail was counted: failures %v, sent %v", r.failures(InvoiceIssued), r.count(InvoiceIssued))
	}
	if strings.Contains(logs, "zoe@example.com") {
		t.Errorf("the WARN line holds the recipient:\n%s", logs)
	}
}

func TestSendAloneFailuresAreCounted(t *testing.T) {
	t.Parallel()
	s := &recorder{err: errors.New("provider down")}
	r := customRig(t, s)
	if err := r.mails.SendAlone(t.Context(), fw.ContextFor(acme), invoiceMail(t)); err == nil {
		t.Fatal("no error")
	}
	if r.failures(InvoiceIssued) != 1 {
		t.Errorf("fw_mail_send_failures_total = %v, want 1", r.failures(InvoiceIssued))
	}
}
