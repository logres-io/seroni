package doclinks_test

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/doclinks"
	"seroni.logres.io/go/doclinks/doclinkstest"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/mail/mailtest"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/usecase/usecasetest"
)

const invoiceKey = "clients/acme/invoices/inv-1.pdf"

func TestALinkIsWrittenWithItsMailAndRedirectsToAFreshSignedURL(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.put(invoiceKey, "%PDF invoice")
	var made doclinks.Link
	err := r.run(acme, func(cx fw.Context) ([]usecase.Step, error) {
		link, err := r.links.New(cx, doclinks.Document{Store: "invoices", Key: invoiceKey, DownloadAs: "invoice-2026-11.pdf"},
			"invoice:inv-1", doclinks.Expires(30*24*time.Hour))
		if err != nil {
			return nil, err
		}
		made = link
		m, err := mail.New(InvoiceIssued, mail.To(mail.Addr("customer@example.test")), mail.Subject("Your invoice"),
			mail.Text("Your invoice: "+link.URL()), mail.HTML(`<a href="`+link.URL()+`">Your invoice</a>`), mail.Reference("invoice:inv-1"))
		if err != nil {
			return nil, err
		}
		mailed, err := r.mails.Mail(cx, m)
		if err != nil {
			return nil, err
		}
		return []usecase.Step{link.Step(), mailed}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(made.URL(), baseURL+"/document-links/"+made.ID()+"?k=") || len(made.URL()) != len(baseURL+"/document-links/")+16+3+43 {
		t.Fatalf("the link's URL has the wrong shape (length %d)", len(made.URL()))
	}
	records, err := doclinkstest.Records(ctx, r.db)
	if err != nil || len(records) != 1 {
		t.Fatalf("records: %v %v", records, err)
	}
	rec := records[0]
	if rec.ID != made.ID() || rec.Client != "acme" || rec.Store != "invoices" || rec.Key != invoiceKey ||
		rec.DownloadName != "invoice-2026-11.pdf" || rec.Reference != "invoice:inv-1" || !rec.CreatedAt.Equal(t0) ||
		!rec.ExpiresAt.Equal(t0.Add(30*24*time.Hour)) || rec.MaxUses != 0 || rec.Uses != 0 || rec.PrincipalID != "usr_ann" || rec.CorrelationID == "" {
		t.Fatalf("record: %+v", rec)
	}
	// the link is in the mail, and only there
	rows, err := mailtest.Written(ctx, r.db)
	if err != nil || len(rows) != 1 {
		t.Fatalf("mail rows: %v %v", rows, err)
	}
	if got := doclinkstest.Find(rows[0].Item.Text); len(got) != 1 || got[0] != made.URL() {
		t.Fatal("the text body does not carry the link")
	}
	if got := doclinkstest.Find(rows[0].Item.HTML); len(got) != 1 || got[0] != made.URL() {
		t.Fatal("the HTML body does not carry the link")
	}
	// a visit answers a redirect to a signed URL made now, valid one minute
	r.clock.Advance(time.Hour)
	v := doclinkstest.Visit(ctx, r.handler, made.URL())
	if v.Status != http.StatusSeeOther || len(v.Body) != 0 {
		t.Fatalf("visit: %d %q", v.Status, v.Body)
	}
	for k, want := range map[string]string{
		"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff",
	} {
		if got := v.Header.Get(k); got != want {
			t.Errorf("%s: %q", k, got)
		}
	}
	loc, err := url.Parse(v.Location)
	if err != nil || !strings.HasPrefix(v.Location, baseURL+"/object-stores/invoices?") {
		t.Fatalf("location: %v", err)
	}
	if exp := loc.Query().Get("exp"); exp != fmt.Sprint(t0.Add(time.Hour+time.Minute).Unix()) {
		t.Errorf("the signed URL expires at %s, want one minute from now", exp)
	}
	// the signed URL serves the document as a download
	doc := doclinkstest.Visit(ctx, r.handler, v.Location)
	if doc.Status != http.StatusOK || string(doc.Body) != "%PDF invoice" || doc.Header.Get("Content-Disposition") != `attachment; filename="invoice-2026-11.pdf"` {
		t.Fatalf("the document: %d %q %q", doc.Status, doc.Body, doc.Header.Get("Content-Disposition"))
	}
	r.clock.Advance(time.Second)
	again := doclinkstest.Visit(ctx, r.handler, made.URL())
	if again.Status != http.StatusSeeOther || again.Location == v.Location {
		t.Fatal("a second visit must get a URL of its own")
	}
	records, err = doclinkstest.Records(ctx, r.db)
	if err != nil || len(records) != 1 {
		t.Fatalf("records: %v", err)
	}
	if records[0].Uses != 2 || !records[0].FirstUsedAt.Equal(t0.Add(time.Hour)) || !records[0].LastUsedAt.Equal(t0.Add(time.Hour+time.Second)) {
		t.Fatalf("uses: %+v", records[0])
	}
	logs := r.logs.String()
	secret := made.URL()[strings.Index(made.URL(), "?k=")+3:]
	if strings.Contains(logs, secret) || strings.Contains(logs, v.Location) || strings.Contains(logs, invoiceKey) {
		t.Fatal("the secret, the signed URL or the key reached the log")
	}
	if !strings.Contains(logs, "document link created") || !strings.Contains(logs, "document link used") {
		t.Fatalf("logs:\n%s", logs)
	}
}

func TestEveryRefusalIsTheOneAnswer(t *testing.T) {
	t.Parallel()
	g := &gate{held: map[string]bool{}}
	r := newRig(t, rigOptions{gate: g})
	ctx := t.Context()
	r.put(invoiceKey, "x")
	r.put("clients/beta/invoices/b.pdf", "x")
	doc := doclinks.Document{Store: "invoices", Key: invoiceKey}
	good := r.link(acme, doc, "invoice:good")
	expired := r.link(acme, doc, "invoice:expired", doclinks.Expires(time.Hour))
	revoked := r.link(acme, doc, "invoice:revoked")
	r.revoke(acme, doclinks.ByReference("invoice:revoked"))
	usedUp := r.link(acme, doc, "invoice:used-up", doclinks.MaxUses(1))
	if v := doclinkstest.Visit(ctx, r.handler, usedUp.URL()); v.Status != http.StatusSeeOther {
		t.Fatalf("the first use: %d", v.Status)
	}
	missing := r.link(acme, doclinks.Document{Store: "invoices", Key: "clients/acme/invoices/never-written.pdf"}, "invoice:missing")
	held := r.link(beta, doclinks.Document{Store: "invoices", Key: "clients/beta/invoices/b.pdf"}, "invoice:held")
	g.hold("beta", true)
	r.clock.Advance(time.Hour) // the expired link's expiry is now

	secretOf := func(u string) string { return u[strings.Index(u, "?k=")+3:] }
	idOf := func(k doclinks.Link) string { return k.ID() }
	base := baseURL + "/document-links/"
	unknownID := "dl_" + strings.Repeat("0", 13)
	cases := map[string]string{
		"expired":           expired.URL(),
		"revoked":           revoked.URL(),
		"used up":           usedUp.URL(),
		"missing value":     missing.URL(),
		"client not served": held.URL(),
		"unknown id":        base + unknownID + "?k=" + secretOf(good.URL()),
		"wrong secret":      base + idOf(good) + "?k=" + secretOf(expired.URL()),
		"no k":              base + idOf(good),
		"k twice":           good.URL() + "&k=" + secretOf(good.URL()),
		"k too short":       base + idOf(good) + "?k=" + secretOf(good.URL())[1:],
		"k not canonical":   base + idOf(good) + "?k=" + secretOf(good.URL())[:42] + "_",
		"id lower case":     base + strings.ToLower(idOf(good)) + "?k=" + secretOf(good.URL()),
		"id not a link's":   base + "run_" + idOf(good)[3:] + "?k=" + secretOf(good.URL()),
	}
	var first doclinkstest.Answer
	n := 0
	for name, u := range cases {
		v := doclinkstest.Visit(ctx, r.handler, u)
		if !doclinkstest.Refused(v) {
			t.Errorf("%s: not the one answer: %d %v %q", name, v.Status, v.Header, v.Body)
			continue
		}
		if n > 0 && !doclinkstest.Alike(first, v) {
			t.Errorf("%s: can be told apart from another refusal: %v / %v", name, v.Header, first.Header)
		}
		first, n = v, n+1
	}
	// the link that is fine still works, and a refusal spent nothing
	if v := doclinkstest.Visit(ctx, r.handler, good.URL()); v.Status != http.StatusSeeOther {
		t.Fatalf("the good link: %d", v.Status)
	}
	if r.count("SELECT uses FROM fw_document_links WHERE id = $1", usedUp.ID()) != 1 {
		t.Error("a refused visit of the used-up link was counted")
	}
	// the reasons are on the server
	logs := r.logs.String()
	for _, reason := range []string{"malformed", "unknown", "expired", "used_up", "revoked", "not_served", "missing"} {
		if !strings.Contains(logs, "reason="+reason) {
			t.Errorf("no refusal logged with the reason %s", reason)
		}
	}
	// a held client that returns is served again
	g.hold("beta", false)
	if v := doclinkstest.Visit(ctx, r.handler, held.URL()); v.Status != http.StatusSeeOther {
		t.Fatalf("a returned client's link: %d", v.Status)
	}
}

func TestOtherMethodsAre405AndSpendNothing(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	r.put(invoiceKey, "x")
	k := r.link(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1", doclinks.MaxUses(1))
	for _, m := range []string{http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions} {
		v := doclinkstest.VisitWith(t.Context(), r.handler, m, k.URL(), nil)
		if v.Status != http.StatusMethodNotAllowed || v.Header.Get("Allow") != "GET" ||
			v.Header.Get("Cache-Control") != "private, no-store" || v.Header.Get("Referrer-Policy") != "no-referrer" {
			t.Errorf("%s: %d Allow %q", m, v.Status, v.Header.Get("Allow"))
		}
	}
	if r.count("SELECT uses FROM fw_document_links") != 0 {
		t.Fatal("another method spent a use")
	}
	if v := doclinkstest.Visit(t.Context(), r.handler, k.URL()); v.Status != http.StatusSeeOther {
		t.Fatalf("GET after the others: %d", v.Status)
	}
}

func TestTheRateLimitAnswers429BeforeReadingTheLink(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{perHour: 2})
	r.put(invoiceKey, "x")
	k := r.link(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1")
	for range 2 {
		if v := doclinkstest.Visit(t.Context(), r.handler, k.URL()); v.Status != http.StatusSeeOther {
			t.Fatalf("within the limit: %d", v.Status)
		}
	}
	v := doclinkstest.Visit(t.Context(), r.handler, k.URL())
	if v.Status != http.StatusTooManyRequests || v.Header.Get("Retry-After") == "" ||
		v.Header.Get("Cache-Control") != "private, no-store" || v.Header.Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("over the limit: %d %v", v.Status, v.Header)
	}
	if r.count("SELECT uses FROM fw_document_links") != 2 {
		t.Fatal("a limited request spent a use")
	}
}

func TestAFailureIs503AndSpendsNoUse(t *testing.T) {
	t.Parallel()
	g := &gate{held: map[string]bool{}}
	r := newRig(t, rigOptions{gate: g})
	r.put(invoiceKey, "x")
	k := r.link(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1", doclinks.MaxUses(1))
	g.fail(errors.New("the registry is down"))
	v := doclinkstest.Visit(t.Context(), r.handler, k.URL())
	if v.Status != http.StatusServiceUnavailable || v.Header.Get("Retry-After") == "" || v.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("a failure: %d %v", v.Status, v.Header)
	}
	if r.count("SELECT uses FROM fw_document_links") != 0 {
		t.Fatal("a failure spent a use")
	}
	g.fail(nil)
	if v := doclinkstest.Visit(t.Context(), r.handler, k.URL()); v.Status != http.StatusSeeOther {
		t.Fatalf("after the failure: %d", v.Status)
	}
}

func TestUsesAreCountedExactlyUnderTheLimit(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	r.put(invoiceKey, "x")
	k := r.link(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1", doclinks.MaxUses(3))
	var mu sync.Mutex
	statuses := map[int]int{}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			v := doclinkstest.Visit(t.Context(), r.handler, k.URL())
			mu.Lock()
			statuses[v.Status]++
			mu.Unlock()
		})
	}
	wg.Wait()
	if statuses[http.StatusSeeOther] != 3 || statuses[http.StatusNotFound] != 9 {
		t.Fatalf("statuses %v", statuses)
	}
	if r.count("SELECT uses FROM fw_document_links") != 3 {
		t.Fatal("the count is not exact")
	}
}

func TestExpiryIsTheInjectedClock(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	r.put(invoiceKey, "x")
	k := r.link(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1", doclinks.Expires(time.Hour))
	r.clock.Advance(59*time.Minute + 59*time.Second)
	if v := doclinkstest.Visit(t.Context(), r.handler, k.URL()); v.Status != http.StatusSeeOther {
		t.Fatalf("before the expiry: %d", v.Status)
	}
	r.clock.Advance(time.Second)
	if v := doclinkstest.Visit(t.Context(), r.handler, k.URL()); !doclinkstest.Refused(v) {
		t.Fatalf("at the expiry: %d", v.Status)
	}
	// the default is 30 days
	d := r.link(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:2")
	recs, _ := doclinkstest.Records(t.Context(), r.db)
	for _, rec := range recs {
		if rec.ID == d.ID() && !rec.ExpiresAt.Equal(r.clock.Now().Add(doclinks.DefaultExpiry)) {
			t.Fatalf("default expiry: %v", rec.ExpiresAt)
		}
	}
}

func TestRevocationReachesOnlyTheClientsLinksThatExist(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	r.put(invoiceKey, "x")
	r.put("clients/beta/x.pdf", "x")
	doc := doclinks.Document{Store: "invoices", Key: invoiceKey}
	a1 := r.link(acme, doc, "invoice:1")
	a2 := r.link(acme, doc, "invoice:1")
	other := r.link(acme, doc, "invoice:2")
	b1 := r.link(beta, doclinks.Document{Store: "invoices", Key: "clients/beta/x.pdf"}, "invoice:1")
	// revoke the old links and send a new one, in one plan: the new one is not revoked
	var fresh doclinks.Link
	if err := r.run(acme, func(cx fw.Context) ([]usecase.Step, error) {
		revoke, err := r.links.Revoke(cx, doclinks.ByReference("invoice:1"))
		if err != nil {
			return nil, err
		}
		fresh, err = r.links.New(cx, doc, "invoice:1")
		if err != nil {
			return nil, err
		}
		return []usecase.Step{revoke, fresh.Step()}, nil
	}); err != nil {
		t.Fatal(err)
	}
	visit := func(k doclinks.Link) int { return doclinkstest.Visit(t.Context(), r.handler, k.URL()).Status }
	if visit(a1) != http.StatusNotFound || visit(a2) != http.StatusNotFound {
		t.Fatal("a revoked link still works")
	}
	if visit(other) != http.StatusSeeOther || visit(b1) != http.StatusSeeOther || visit(fresh) != http.StatusSeeOther {
		t.Fatal("the revocation reached a link of another reference, another client or a later step")
	}
	recs, _ := doclinkstest.Records(t.Context(), r.db)
	for _, rec := range recs {
		if (rec.ID == a1.ID() || rec.ID == a2.ID()) && (rec.RevokedAt.IsZero() || rec.RevokedCorrelationID == "") {
			t.Errorf("revoked row %+v", rec)
		}
	}
	// by id, of another client's link: nothing; of the client's own: revoked; again: nothing, no error
	r.revoke(beta, doclinks.ByID(other.ID()))
	if visit(other) != http.StatusSeeOther {
		t.Fatal("a client revoked another client's link")
	}
	r.revoke(acme, doclinks.ByID(other.ID()))
	r.revoke(acme, doclinks.ByID(other.ID()))
	r.revoke(acme, doclinks.ByReference("invoice:none"))
	if visit(other) != http.StatusNotFound {
		t.Fatal("revocation by id")
	}
	if !strings.Contains(r.logs.String(), "document links revoked") {
		t.Error("no line for the revocation")
	}
	// refusals of Revoke
	for name, c := range map[string]struct {
		cx    fw.Context
		which doclinks.Revocation
		want  string
	}{
		"platform":       {fw.ContextFor(fw.PlatformClient), doclinks.ByReference("x"), doclinks.ReasonNoClient},
		"malformed id":   {acme, doclinks.ByID("dl_nope"), doclinks.ReasonInvalidID},
		"empty ref":      {acme, doclinks.ByReference("bad\nref"), doclinks.ReasonInvalidReference},
		"run id":         {acme, doclinks.ByID("run_" + a1.ID()[3:]), doclinks.ReasonInvalidID},
		"long reference": {acme, doclinks.ByReference(strings.Repeat("é", 256)), doclinks.ReasonInvalidReference},
	} {
		_, err := r.links.Revoke(c.cx, c.which)
		var ie *doclinks.InvalidLinkError
		if !errors.As(err, &ie) || ie.Reason != c.want {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := r.links.Revoke(acme, doclinks.Revocation{}); !errors.Is(err, doclinks.ErrZeroRevocation) {
		t.Errorf("the zero revocation: %v", err)
	}
	if _, err := r.links.Revoke(fw.Context{}, doclinks.ByID(a1.ID())); !errors.Is(err, fw.ErrZeroContext) {
		t.Errorf("the zero Context: %v", err)
	}
}

func TestNewRefusesAndNamesTheFieldNotTheValue(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	good := doclinks.Document{Store: "invoices", Key: invoiceKey}
	c1 := fw.ContextFor(fw.MustClientID("c1"))
	cases := map[string]struct {
		cx   fw.Context
		doc  doclinks.Document
		ref  string
		opts []doclinks.LinkOption
		want string
	}{
		"platform client":      {fw.ContextFor(fw.PlatformClient), doclinks.Document{Store: "invoices", Key: "clients/_platform/x"}, "r", nil, doclinks.ReasonNoClient},
		"unknown store":        {acme, doclinks.Document{Store: "secret-store-name", Key: invoiceKey}, "r", nil, doclinks.ReasonUnknownStore},
		"cannot sign":          {acme, doclinks.Document{Store: "plain", Key: invoiceKey}, "r", nil, doclinks.ReasonCannotSign},
		"invalid key":          {acme, doclinks.Document{Store: "invoices", Key: "clients/acme/../x"}, "r", nil, doclinks.ReasonInvalidKey},
		"another client's key": {acme, doclinks.Document{Store: "invoices", Key: "clients/beta/x.pdf"}, "r", nil, doclinks.ReasonKeyOutsideClient},
		"a longer client id":   {c1, doclinks.Document{Store: "invoices", Key: "clients/c10/x.pdf"}, "r", nil, doclinks.ReasonKeyOutsideClient},
		"download name":        {acme, doclinks.Document{Store: "invoices", Key: invoiceKey, DownloadAs: "a/b.pdf"}, "r", nil, doclinks.ReasonInvalidDownloadName},
		"empty reference":      {acme, good, "", nil, doclinks.ReasonInvalidReference},
		"control in reference": {acme, good, "invoice:\x01", nil, doclinks.ReasonInvalidReference},
		"reference too long":   {acme, good, strings.Repeat("x", 256), nil, doclinks.ReasonInvalidReference},
		"expiry too short":     {acme, good, "r", []doclinks.LinkOption{doclinks.Expires(59 * time.Minute)}, doclinks.ReasonInvalidExpiry},
		"expiry too long":      {acme, good, "r", []doclinks.LinkOption{doclinks.Expires(91 * 24 * time.Hour)}, doclinks.ReasonInvalidExpiry},
		"expiry zero":          {acme, good, "r", []doclinks.LinkOption{doclinks.Expires(0)}, doclinks.ReasonInvalidExpiry},
		"no uses":              {acme, good, "r", []doclinks.LinkOption{doclinks.MaxUses(0)}, doclinks.ReasonInvalidMaxUses},
		"too many uses":        {acme, good, "r", []doclinks.LinkOption{doclinks.MaxUses(1001)}, doclinks.ReasonInvalidMaxUses},
	}
	for name, c := range cases {
		_, err := r.links.New(c.cx, c.doc, c.ref, c.opts...)
		var ie *doclinks.InvalidLinkError
		if !errors.As(err, &ie) || ie.Reason != c.want {
			t.Errorf("%s: %v, want %s", name, err, c.want)
			continue
		}
		if strings.Contains(err.Error(), "secret-store-name") || strings.Contains(err.Error(), "clients/") || strings.Contains(err.Error(), "invoice:") {
			t.Errorf("%s: the error names a value: %v", name, err)
		}
	}
	if _, err := r.links.New(fw.Context{}, good, "r"); !errors.Is(err, fw.ErrZeroContext) {
		t.Errorf("the zero Context: %v", err)
	}
	// the bounds themselves are allowed; 255 code points of a reference are too
	for _, opts := range [][]doclinks.LinkOption{
		{doclinks.Expires(time.Hour), doclinks.MaxUses(1)}, {doclinks.Expires(90 * 24 * time.Hour), doclinks.MaxUses(1000)},
	} {
		if _, err := r.links.New(acme, good, strings.Repeat("é", 255), opts...); err != nil {
			t.Errorf("at the bounds: %v", err)
		}
	}
}

func TestALinkPrintsRedactedAndRefusesJSON(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	k, err := r.links.New(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1")
	if err != nil {
		t.Fatal(err)
	}
	want := "[document link " + k.ID() + "]"
	secret := k.URL()[strings.Index(k.URL(), "?k=")+3:]
	var printed []string
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x"} {
		printed = append(printed, fmt.Sprintf(verb, k))
	}
	printed = append(printed, fmt.Sprint(k), fmt.Sprintf("%v", struct{ L doclinks.Link }{k}), k.String())
	var logged bytes.Buffer
	slog.New(slog.NewJSONHandler(&logged, nil)).Info("x", slog.Any("link", k))
	slog.New(slog.NewTextHandler(&logged, nil)).Info("x", "link", k)
	printed = append(printed, logged.String())
	for _, p := range printed {
		if strings.Contains(p, secret) || !strings.Contains(p, want) {
			t.Errorf("printed %q", p)
		}
	}
	if _, err := json.Marshal(k); err == nil {
		t.Error("a link was written as JSON")
	}
	if _, err := json.Marshal(struct{ L doclinks.Link }{k}); err == nil {
		t.Error("a link inside a value was written as JSON")
	}
	if _, err := k.MarshalText(); err == nil {
		t.Error("a link was written as text")
	}
	var zero doclinks.Link
	if !zero.IsZero() || zero.Step() != nil {
		t.Error("the zero Link has a step")
	}
}

func TestWriteWritesTheRowInTheCallersTransaction(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	r.put(invoiceKey, "x")
	k, err := r.links.New(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1")
	if err != nil {
		t.Fatal(err)
	}
	m, err := mail.New(InvoiceIssued, mail.To(mail.Addr("customer@example.test")), mail.Subject("Invoice"), mail.Text(k.URL()))
	if err != nil {
		t.Fatal(err)
	}
	// rolled back: nothing
	_ = usecasetest.InTx(ctx, r.db, func(tx *database.Tx) error {
		if err := r.links.Write(ctx, tx, k); err != nil {
			t.Fatal(err)
		}
		return errors.New("roll back")
	})
	if r.count("SELECT count(*) FROM fw_document_links") != 0 {
		t.Fatal("a rolled-back link was kept")
	}
	if err := usecasetest.InTx(ctx, r.db, func(tx *database.Tx) error {
		if err := r.links.Write(ctx, tx, k); err != nil {
			return err
		}
		return r.mails.Send(ctx, tx, acme, m)
	}); err != nil {
		t.Fatal(err)
	}
	if v := doclinkstest.Visit(ctx, r.handler, k.URL()); v.Status != http.StatusSeeOther {
		t.Fatalf("a written link: %d", v.Status)
	}
	if err := r.links.Write(ctx, nil, k); err == nil {
		t.Error("Write without a transaction")
	}
	if err := usecasetest.InTx(ctx, r.db, func(tx *database.Tx) error { return r.links.Write(ctx, tx, doclinks.Link{}) }); !errors.Is(err, doclinks.ErrZeroLink) {
		t.Errorf("the zero Link: %v", err)
	}
}

func TestARetriedAttemptMakesANewLinkAndOnlyTheCommittedOneWorks(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{})
	r.put(invoiceKey, "x")
	var made []doclinks.Link
	attempt := 0
	_, err := r.retried.Run(t.Context(), acme, func(cx fw.Context) ([]usecase.Step, error) {
		attempt++
		k, err := r.links.New(cx, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1")
		if err != nil {
			return nil, err
		}
		made = append(made, k)
		steps := []usecase.Step{k.Step()}
		if attempt == 1 { // a statement that fails as a serialization failure would: the attempt is discarded
			steps = append(steps, usecase.Statement(cx, func(ctx context.Context, tx *database.Tx) error {
				_, err := tx.Conn().Exec(ctx, "DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$")
				return err
			}))
		}
		return steps, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(made) != 2 || made[0].ID() == made[1].ID() || made[0].URL() == made[1].URL() {
		t.Fatalf("attempts made %d links", len(made))
	}
	if v := doclinkstest.Visit(t.Context(), r.handler, made[0].URL()); !doclinkstest.Refused(v) {
		t.Fatal("the discarded attempt's link works")
	}
	if v := doclinkstest.Visit(t.Context(), r.handler, made[1].URL()); v.Status != http.StatusSeeOther {
		t.Fatal("the committed link does not work")
	}
	if n := strings.Count(r.logs.String(), "document link created"); n != 1 {
		t.Fatalf("%d lines for one committed link", n)
	}
}

func TestAnApplicationsPageIsTheOneAnswerForItsLanguage(t *testing.T) {
	t.Parallel()
	var seen []string
	var mu sync.Mutex
	page := func(lang string) []byte {
		mu.Lock()
		seen = append(seen, lang)
		mu.Unlock()
		if strings.HasPrefix(lang, "af") {
			return []byte("<p>Hierdie skakel is nie geldig nie.</p>")
		}
		return nil // the framework's page
	}
	r := newRig(t, rigOptions{page: page})
	k := r.link(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "invoice:1", doclinks.Expires(time.Hour))
	r.clock.Advance(time.Hour)
	af := doclinkstest.VisitWith(t.Context(), r.handler, http.MethodGet, k.URL(), http.Header{"Accept-Language": {"af-ZA,en;q=0.8"}})
	if !doclinkstest.RefusedWith(af, page("af-za")) {
		t.Fatalf("the Afrikaans page: %d %q", af.Status, af.Body)
	}
	en := doclinkstest.VisitWith(t.Context(), r.handler, http.MethodGet, k.URL(), http.Header{"Accept-Language": {"en"}})
	if !doclinkstest.Refused(en) {
		t.Fatalf("the default page: %q", en.Body)
	}
	if len(seen) < 3 || seen[0] != "af-za" || seen[2] != "en" {
		t.Fatalf("languages given: %v", seen)
	}
}
