// Package mail is outbound mail, the framework's half (mail contract, docs/contracts/mail.md): the
// message types an application declares in code and syncs to the platform, the message and its
// checks, and sending it. With mail.driver=platform it is a MAIL row of the application's outbox,
// written in the transaction of the change that causes it, and the platform sends it: limits,
// repeat and loop protection, the suppression list, pausing and the sender identities are the
// platform's, and the mail is durable. With mail.driver=smtp (the built-in sender) or
// mail.driver=custom (a [Transport] given with [WithTransport]) the framework hands the mail to the
// sender itself, once the use case has committed, and writes no outbox row.
//
// A direct driver is not durable: a crash between the commit and the send, or a provider outage,
// loses the mail. For a mail that must not be lost, write a dispatch job in the use case and call
// [Mails.SendAlone] from the job's handler (it returns the sender's error, so the job is delivered
// again), or use the platform driver.
//
// A type is a package-level value given to [Declare]; a message is made with [New] from the bodies
// the application rendered (a templ component with the recipient's language for the HTML, a plain
// function for the text), and added to a use case's plan as the step [Mails.Mail] returns, or sent
// outside a use case with [Mails.Send]. Outcomes (sent, delivered, bounced, complained, dropped) come back as
// platform events, received on a named dispatch endpoint with flowcatalyst.OnMailOutcomes.
//
//	var InvoiceIssued = mail.NewType("orders:billing:invoice:issued", "Invoice issued",
//		"Sent to the customer when an invoice is issued.", mail.RepeatWindow(time.Hour))
//
//	m, err := mail.New(InvoiceIssued,
//		mail.To(mail.Named(customer.Email, customer.Name)),
//		mail.Subject(subject), mail.Text(text), mail.HTML(html),
//		mail.Reference("invoice:"+invoice.ID))
//	if err != nil {
//		return nil, err
//	}
//	mailed, err := mails.Mail(cx, m)
//	if err != nil {
//		return nil, err
//	}
//	return usecase.NewPlan(issued, usecase.Update(invoice, repo), mailed), nil
//
// No attachments: a mail links to a route of the application, which checks the reader and
// redirects to a fresh signed read URL (objectstore.ReadURL). A presigned URL in a body is refused.
// A reader who signs in gets a route behind the application's sign-in; a reader without an account
// gets a document link (package doclinks), made in the same use case: link.Step() and the mail's
// step in one plan, the link's URL in the bodies and nowhere else.
// With the platform driver nothing is sent until the platform's half of the contract exists.
package mail

import "context"

// Driver is the value of mail.driver (mail contract section 6).
type Driver string

// The drivers.
const (
	// DriverPlatform writes a MAIL row to the application's outbox; the platform sends it.
	DriverPlatform Driver = "platform"
	// DriverSMTP sends each mail itself over SMTP (configured under mail.smtp.*) and writes no
	// outbox row. Allowed in every environment. Not durable: see the package documentation.
	DriverSMTP Driver = "smtp"
	// DriverCustom sends each mail through the [Transport] given with [WithTransport] and writes no
	// outbox row. Allowed in every environment, and required to have a sender. Not durable.
	DriverCustom Driver = "custom"
	// DriverLog writes nothing and logs each message once the run commits (its id, type, client,
	// recipients, subject and text body; the HTML body's length only), so a developer can read a
	// sign-in link from the console. Refused at start-up unless APP_ENV is local or test.
	DriverLog Driver = "log"
)

// SMTPTLSMode controls transport encryption for [DriverSMTP].
type SMTPTLSMode string

const (
	// SMTPTLSStartTLS connects plain and upgrades via STARTTLS (default, typically port 587).
	SMTPTLSStartTLS SMTPTLSMode = "starttls"
	// SMTPTLSImplicit connects directly over TLS (typically port 465).
	SMTPTLSImplicit SMTPTLSMode = "tls"
	// SMTPTLSNone disables TLS; refused at start-up unless APP_ENV is local or test.
	SMTPTLSNone SMTPTLSMode = "none"
)

// Addr is an address without a display name.
func Addr(address string) Address { return Address{Address: address} }

// Named is an address with a display name.
func Named(address, name string) Address { return Address{Address: address, Name: name} }

// Transport sends one mail (it is not called Sender: [Sender] is the message option that names a
// sender identity): the built-in SMTP sender (mail.driver=smtp) and a sender an
// application gives with [WithTransport] (mail.driver=custom) implement it. It is given the same mail
// item document a MAIL outbox row carries, so a custom sender sees exactly what the platform would
// have been sent, and returns an error when the mail was not sent.
//
// The document holds the recipients' addresses: a sender must not log them or put them in a span or
// an error. A sender may be called from several goroutines at once.
type Transport interface {
	Send(ctx context.Context, doc Document) error
}
