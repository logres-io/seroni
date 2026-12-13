// Package mail is outbound mail, the framework's half (mail contract, docs/contracts/mail.md): the
// message types an application declares in code and syncs to the platform, the message and its
// checks, and sending it as a MAIL row of the application's outbox, in the transaction of the
// change that causes it. The platform sends it: the framework holds no provider driver and no
// provider credential in any environment. Limits, repeat and loop protection, the suppression list,
// pausing and the sender identities are the platform's.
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
// Nothing is sent until the platform's half of the contract exists.
package mail

// Driver is the value of mail.driver (mail contract section 6).
type Driver string

// The drivers.
const (
	// DriverPlatform writes a MAIL row to the application's outbox; the platform sends it.
	DriverPlatform Driver = "platform"
	// DriverSMTP writes a MAIL row to the application's outbox; the standalone outbox worker sends
	// it directly via SMTP (configured under mail.smtp.*). Allowed in every environment.
	DriverSMTP Driver = "smtp"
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
