package cms

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/internal/conformance"
)

const cmsNamesVector = "filesign/cms-name-constraints.json"

func TestConformanceVectors_CMSNameConstraints(t *testing.T) {
	t.Parallel()
	var v cmsChainsFile
	conformance.ReadJSON(t, cmsNamesVector, &v)
	now, err := time.Parse(time.RFC3339, v.Now)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := base64.StdEncoding.DecodeString(v.PayloadBase64)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			roots := x509.NewCertPool()
			if !roots.AppendCertsFromPEM([]byte(c.RootPEM)) {
				t.Fatal("no root certificate")
			}
			sig, err := base64.StdEncoding.DecodeString(c.SignatureBase64)
			if err != nil {
				t.Fatal(err)
			}
			got := "valid"
			if _, err = VerifyDetached(sig, bytes.NewReader(payload), VerifyOptions{Roots: roots, VerifyTime: now}); err != nil {
				got = ReasonOf(err)
			}
			if got != c.Expect {
				t.Fatalf("got %q (%v), want %q", got, err, c.Expect)
			}
		})
	}
}

// TestCMSNameConstraints_WriteVectors makes the vector; the private keys are thrown away.
func TestCMSNameConstraints_WriteVectors(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/" + cmsNamesVector)
	}
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	newKey := func() *ecdsa.PrivateKey {
		k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		must(err)
		return k
	}
	serial := int64(0)
	issue := func(cn string, pub crypto.PublicKey, parent *x509.Certificate, key crypto.Signer, change func(*x509.Certificate)) *x509.Certificate {
		serial++
		tmpl := &x509.Certificate{
			SerialNumber: big.NewInt(serial),
			Subject:      pkix.Name{CommonName: cn},
			NotBefore:    now.Add(-time.Hour),
			NotAfter:     now.Add(24 * time.Hour),
		}
		change(tmpl)
		if parent == nil {
			parent = tmpl
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, parent, pub, key)
		must(err)
		// CreateCertificate needs only these of a parent, and not every case parses.
		return &x509.Certificate{Raw: der, RawSubject: rawSubject(t, cn), PublicKey: pub, Subject: tmpl.Subject, SerialNumber: tmpl.SerialNumber, RawIssuer: rawSubject(t, parent.Subject.CommonName)}
	}
	type change = func(*x509.Certificate)
	ca := func(limits change) change {
		return func(c *x509.Certificate) {
			c.IsCA, c.BasicConstraintsValid, c.KeyUsage, c.MaxPathLen = true, true, x509.KeyUsageCertSign, -1
			c.PermittedDNSDomainsCritical = true
			limits(c)
		}
	}
	none := func(*x509.Certificate) {}
	permitDNS := func(d ...string) change { return func(c *x509.Certificate) { c.PermittedDNSDomains = d } }
	excludeDNS := func(d ...string) change { return func(c *x509.Certificate) { c.ExcludedDNSDomains = d } }
	permitMail := func(d ...string) change {
		return func(c *x509.Certificate) { c.PermittedEmailAddresses = d }
	}
	permitURI := func(d ...string) change { return func(c *x509.Certificate) { c.PermittedURIDomains = d } }
	ranges := func(cidrs ...string) []*net.IPNet {
		out := make([]*net.IPNet, 0, len(cidrs))
		for _, s := range cidrs {
			_, n, err := net.ParseCIDR(s)
			must(err)
			out = append(out, n)
		}
		return out
	}
	permitIP := func(cidrs ...string) change {
		return func(c *x509.Certificate) { c.PermittedIPRanges = ranges(cidrs...) }
	}
	dns := func(d ...string) change { return func(c *x509.Certificate) { c.DNSNames = d } }
	mail := func(d ...string) change { return func(c *x509.Certificate) { c.EmailAddresses = d } }
	ip := func(a string) change { return func(c *x509.Certificate) { c.IPAddresses = []net.IP{net.ParseIP(a)} } }
	uri := func(s string) change {
		return func(c *x509.Certificate) {
			u, err := url.Parse(s)
			must(err)
			c.URIs = []*url.URL{u}
		}
	}
	raw := func(critical bool, id int, value []byte) change {
		return func(c *x509.Certificate) {
			c.ExtraExtensions = append(c.ExtraExtensions, pkix.Extension{Id: asn1.ObjectIdentifier{2, 5, 29, id}, Critical: critical, Value: value})
		}
	}
	node := func(tag byte, children ...[]byte) []byte {
		body := bytes.Join(children, nil)
		if len(body) > 127 {
			t.Fatal("value too long for this encoder")
		}
		return append([]byte{tag, byte(len(body))}, body...)
	}
	directoryName := node(0xa4, rawSubject(t, "Acme"))
	directoryLimit := node(0x30, node(0xa0, node(0x30, directoryName)))

	payload := []byte("HDR;BUKRS=1000\nITEM;0001;EUR;4200.50\n")
	sum := sha256.Sum256(payload)
	v := cmsChainsFile{
		Description:   "Name constraints (RFC 5280, 4.2.1.10) of a certificate between an explicit root and the signer: DNS names, IP addresses, email addresses and URIs; wildcards, leading periods, constraints that are not understood, and malformed extensions.",
		Now:           now.Format(time.RFC3339),
		PayloadBase64: base64.StdEncoding.EncodeToString(payload),
	}
	rootKey, interKey, subKey, leafKey := newKey(), newKey(), newKey(), newKey()
	add := func(name string, inRoot, inInter, inSub, inLeaf change, expect string) {
		root := issue("Acme Root", rootKey.Public(), nil, rootKey, ca(inRoot))
		inter := issue("Acme Limited CA", interKey.Public(), root, rootKey, ca(inInter))
		chain := []*x509.Certificate{inter}
		parent, parentKey := inter, interKey
		if inSub != nil {
			parent, parentKey = issue("Acme Sub CA", subKey.Public(), inter, interKey, ca(inSub)), subKey
			chain = append(chain, parent)
		}
		leaf := issue("Acme Files", leafKey.Public(), parent, parentKey, inLeaf)
		for _, o := range chain {
			leaf.Raw = append(bytes.Clone(leaf.Raw), o.Raw...)
		}
		sig, err := ecdsa.SignASN1(rand.Reader, leafKey, sum[:])
		must(err)
		cms := buildDetachedCMS(t, leaf, oidSHA256, pkix.AlgorithmIdentifier{Algorithm: oidECDSAWithSHA256}, sig, nil)
		v.Cases = append(v.Cases, cmsChainsCase{
			Name:            name,
			RootPEM:         string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: root.Raw})),
			SignatureBase64: base64.StdEncoding.EncodeToString(cms),
			Expect:          expect,
		})
	}
	const valid, untrusted, malformed = "valid", "untrusted_signer", "malformed"
	for _, c := range []struct {
		name   string
		limits change
		leaf   change
		expect string
	}{
		{"dns_the_domain_itself", permitDNS("acme.example.test"), dns("acme.example.test"), valid},
		{"dns_subdomain_in_other_case", permitDNS("Acme.Example.test"), dns("files.ACME.example.test"), valid},
		{"dns_other_domain_with_the_same_end", permitDNS("acme.example.test"), dns("notacme.example.test"), untrusted},
		{"dns_second_name_outside", permitDNS("acme.example.test"), dns("a.acme.example.test", "globex.example.test"), untrusted},
		{"dns_one_of_two_domains", permitDNS("globex.example.test", "acme.example.test"), dns("a.acme.example.test"), valid},
		{"dns_leading_period_subdomain", permitDNS(".acme.example.test"), dns("a.acme.example.test"), valid},
		{"dns_leading_period_the_domain_itself", permitDNS(".acme.example.test"), dns("acme.example.test"), untrusted},
		{"dns_excluded", excludeDNS("globex.example.test"), dns("a.globex.example.test"), untrusted},
		{"dns_not_excluded", excludeDNS("globex.example.test"), dns("a.acme.example.test"), valid},
		{"dns_wildcard_permitted", permitDNS("acme.example.test"), dns("*.acme.example.test"), valid},
		{"dns_wildcard_covers_an_excluded_name", excludeDNS("secret.acme.example.test"), dns("*.acme.example.test"), untrusted},
		{"dns_wildcard_covers_a_permitted_name_only_in_part", permitDNS("files.acme.example.test"), dns("*.acme.example.test"), untrusted},
		{"dns_everything_excluded", excludeDNS(""), dns("acme.example.test"), untrusted},
		{"dns_malformed_name_under_a_constraint", permitDNS("acme.example.test"), dns("a..acme.example.test"), untrusted},
		{"dns_constraint_does_not_limit_email", permitDNS("acme.example.test"), mail("files@globex.example.test"), valid},

		{"ip_in_range", permitIP("192.0.2.0/24"), ip("192.0.2.7"), valid},
		{"ip_outside", permitIP("192.0.2.0/24"), ip("198.51.100.7"), untrusted},
		{"ip_v6_under_a_v4_range", permitIP("192.0.2.0/24"), ip("2001:db8::7"), untrusted},
		{"ip_v6_in_range", permitIP("192.0.2.0/24", "2001:db8::/33"), ip("2001:db8:7fff::7"), valid},
		{"ip_v6_outside", permitIP("2001:db8::/33"), ip("2001:db8:8000::7"), untrusted},

		{"email_host", permitMail("acme.example.test"), mail("files@acme.example.test"), valid},
		{"email_leading_period", permitMail(".acme.example.test"), mail("files@acme.example.test"), untrusted},
		{"email_exact_mailbox", permitMail("files@acme.example.test"), mail("files@ACME.example.test"), valid},
		{"email_other_mailbox", permitMail("files@acme.example.test"), mail("Files@acme.example.test"), untrusted},
		{"email_quoted_mailbox", permitMail("files@acme.example.test"), mail(`"files"@acme.example.test`), valid},
		{"email_malformed_under_a_constraint", permitMail("acme.example.test"), mail("acme.example.test"), untrusted},

		{"uri_host_with_user_and_path", permitURI("acme.example.test"), uri("https://ann@files.acme.example.test/a?b@globex.example.test"), valid},
		{"uri_outside", permitURI("acme.example.test"), uri("https://globex.example.test/acme.example.test"), untrusted},
		{"uri_user_that_looks_like_the_host", permitURI("acme.example.test"), uri("https://acme.example.test@globex.example.test/"), untrusted},
		{"uri_without_host_under_any_constraint", permitDNS("acme.example.test"), uri("urn:acme:files"), untrusted},
		{"uri_with_ip_under_any_constraint", permitDNS("acme.example.test"), uri("https://192.0.2.7/"), untrusted},

		{"critical_constraint_of_another_kind", raw(true, 30, directoryLimit), none, untrusted},
		{"other_constraint_of_another_kind", raw(false, 30, directoryLimit), dns("acme.example.test"), valid},
		{"critical_names_of_another_kind", none, raw(true, 17, node(0x30, directoryName)), untrusted},
		{"other_names_of_another_kind", permitDNS("acme.example.test"), raw(false, 17, node(0x30, directoryName)), valid},

		{"constraints_empty", raw(true, 30, node(0x30)), none, malformed},
		{"constraint_with_a_broken_mask", raw(true, 30, node(0x30, node(0xa0, node(0x30, node(0x87, []byte{192, 0, 2, 0, 255, 0, 255, 0}))))), none, malformed},
		{"constraint_that_ends_with_a_period", raw(true, 30, node(0x30, node(0xa0, node(0x30, node(0x82, []byte("acme.")))))), none, malformed},
		{"name_not_ascii", none, raw(false, 17, node(0x30, node(0x82, []byte{0xc3, 0xa9}))), malformed},
		{"ip_of_five_bytes", none, raw(false, 17, node(0x30, node(0x87, []byte{1, 2, 3, 4, 5}))), malformed},
	} {
		add(c.name, none, c.limits, nil, c.leaf, c.expect)
	}
	add("limit_in_the_root", permitDNS("acme.example.test"), none, nil, dns("globex.example.test"), untrusted)
	add("limit_two_levels_up", none, permitDNS("acme.example.test"), none, dns("globex.example.test"), untrusted)
	add("name_of_a_certificate_in_between", none, permitDNS("acme.example.test"), dns("globex.example.test"), none, untrusted)
	add("every_limit_counts", none, permitDNS("example.test"), permitDNS("acme.example.test"), dns("globex.example.test"), untrusted)
	add("limit_does_not_bind_its_own_names", none, func(c *x509.Certificate) {
		permitDNS("acme.example.test")(c)
		dns("globex.example.test")(c)
	}, nil, dns("acme.example.test"), valid)

	b, err := json.MarshalIndent(v, "", "  ")
	must(err)
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", filepath.FromSlash(cmsNamesVector))
	must(os.WriteFile(path, append(b, '\n'), 0o644))
}

func rawSubject(t *testing.T, cn string) []byte {
	t.Helper()
	b, err := asn1.Marshal(pkix.Name{CommonName: cn}.ToRDNSequence())
	if err != nil {
		t.Fatal(err)
	}
	return b
}
