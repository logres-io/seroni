package doclinks_test

import (
	"strings"
	"testing"

	"seroni.logres.io/go/doclinks"
	"seroni.logres.io/go/fw"
)

func TestBuildReportsEveryProblemAtOnce(t *testing.T) {
	t.Parallel()
	_, err := tryRig(t, rigOptions{
		env:     map[string]string{"DOCUMENT_LINKS_PUBLIC_BASE_URL": "ftp://files.example.test", "DOCUMENT_LINKS_PATH": "/links/"},
		declare: []doclinks.DeclareOption{doclinks.ClientPrefix(func(c fw.ClientID) string { return "clients/" + c.String() })},
		noTable: true, noLimit: true, noStores: true,
	})
	got := problemsOf(err)
	for _, want := range []string{
		"document-links.public-base-url", "must be an https URL",
		"document-links.path",
		"no rate limit",
		"fw_document_links is not registered with the partition manager",
		"no object stores",
		"must answer a prefix that ends with /",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
}

func TestBuildNeedsAPublicBaseURL(t *testing.T) {
	t.Parallel()
	_, err := tryRig(t, rigOptions{env: map[string]string{"DOCUMENT_LINKS_PUBLIC_BASE_URL": ""}})
	if got := problemsOf(err); !strings.Contains(got, "no public base URL") {
		t.Fatalf("problems:\n%s", got)
	}
	_, err = tryRig(t, rigOptions{env: map[string]string{"DOCUMENT_LINKS_PUBLIC_BASE_URL": "https://app.example.test/?x=1"}})
	if got := problemsOf(err); !strings.Contains(got, "without user, query or fragment") {
		t.Fatalf("problems:\n%s", got)
	}
}

func TestAPathAndAClientPrefixOfTheApplicationsOwn(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigOptions{
		env:     map[string]string{"DOCUMENT_LINKS_PATH": "/d", "DOCUMENT_LINKS_PUBLIC_BASE_URL": baseURL + "/"},
		declare: []doclinks.DeclareOption{doclinks.ClientPrefix(func(c fw.ClientID) string { return "tenants/" + c.String() + "/docs/" })},
	})
	if _, err := r.links.New(acme, doclinks.Document{Store: "invoices", Key: invoiceKey}, "r"); err == nil {
		t.Fatal("a key under the default prefix was accepted")
	}
	r.put("tenants/acme/docs/a.pdf", "x")
	k := r.link(acme, doclinks.Document{Store: "invoices", Key: "tenants/acme/docs/a.pdf"}, "r")
	if !strings.HasPrefix(k.URL(), baseURL+"/d/dl_") {
		t.Fatalf("the URL does not use the path: %s", k.ID())
	}
}

func TestTheTableDeclaration(t *testing.T) {
	t.Parallel()
	tb := doclinks.Table()
	if tb.Name != "fw_document_links" || tb.Ahead != 4 || tb.Retention.String() == "" {
		t.Fatalf("table: %+v", tb)
	}
	if doclinks.Retention != 105*24*60*60*1e9 || doclinks.MaxExpiry+15*24*60*60*1e9 != doclinks.Retention {
		t.Fatal("the retention is the longest expiry and 15 days")
	}
}
