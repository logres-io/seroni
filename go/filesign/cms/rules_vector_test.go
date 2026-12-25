package cms

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/internal/conformance"
)

const cmsRulesVector = "filesign/cms-rules.json"

func TestConformanceVectors_CMSRules(t *testing.T) {
	t.Parallel()
	runCMSChains(t, cmsRulesVector)
}

// TestCMSRules_WriteVectors makes what no signing program writes; the private keys are thrown away.
func TestCMSRules_WriteVectors(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate conformance/" + cmsRulesVector)
	}
	now := time.Date(2026, 12, 9, 11, 0, 0, 0, time.UTC)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	der := func(v any) []byte {
		b, err := asn1.Marshal(v)
		must(err)
		return b
	}
	node := func(tag byte, children ...[]byte) []byte {
		return der(asn1.RawValue{Class: int(tag >> 6), Tag: int(tag & 0x1f), IsCompound: tag&0x20 != 0, Bytes: bytes.Join(children, nil)})
	}
	newKey := func() *ecdsa.PrivateKey {
		k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		must(err)
		return k
	}
	type change = func(*x509.Certificate)
	serial := int64(0)
	issue := func(cn string, pub crypto.PublicKey, parent *x509.Certificate, key crypto.Signer, changes ...change) *x509.Certificate {
		serial++
		tmpl := &x509.Certificate{SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: cn}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(24 * time.Hour)}
		for _, c := range changes {
			c(tmpl)
		}
		if parent == nil {
			parent = tmpl
		}
		raw, err := x509.CreateCertificate(rand.Reader, tmpl, parent, pub, key)
		must(err)
		// CreateCertificate needs only these of a parent, and not every case parses.
		return &x509.Certificate{Raw: raw, RawSubject: rawSubject(t, cn), PublicKey: pub, Subject: tmpl.Subject, SerialNumber: tmpl.SerialNumber, RawIssuer: rawSubject(t, parent.Subject.CommonName)}
	}
	ca := func(c *x509.Certificate) {
		c.IsCA, c.BasicConstraintsValid, c.KeyUsage, c.MaxPathLen = true, true, x509.KeyUsageCertSign, -1
	}
	uses := func(u x509.KeyUsage) change { return func(c *x509.Certificate) { c.KeyUsage = u } }
	expired := func(c *x509.Certificate) { c.NotAfter = now.Add(-time.Minute) }

	payload := []byte("HDR;BUKRS=1000\nITEM;0001;EUR;4200.50\n")
	sum := sha256.Sum256(payload)
	v := cmsChainsFile{
		Description:   "What no signing program writes: certificates that may not issue others, attributes that are missing, there twice or contradict, algorithms that do not fit, and RSA signatures with a wrong padding.",
		Now:           now.Format(time.RFC3339),
		PayloadBase64: base64.StdEncoding.EncodeToString(payload),
	}
	rootKey, leafKey := newKey(), newKey()
	root := issue("Acme Root", rootKey.Public(), nil, rootKey, ca)
	add := func(name string, root *x509.Certificate, cms []byte, expect string) {
		v.Cases = append(v.Cases, cmsChainsCase{
			Name:            name,
			RootPEM:         string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: root.Raw})),
			SignatureBase64: base64.StdEncoding.EncodeToString(cms),
			Expect:          expect,
		})
	}
	ecdsaSHA256 := pkix.AlgorithmIdentifier{Algorithm: oidECDSAWithSHA256}
	ecSign := func(message []byte) []byte {
		h := sha256.Sum256(message)
		sig, err := ecdsa.SignASN1(rand.Reader, leafKey, h[:])
		must(err)
		return sig
	}
	sign := func(leaf *x509.Certificate, others ...*x509.Certificate) []byte {
		bag := *leaf // buildDetachedCMS embeds Raw as it stands
		for _, o := range others {
			bag.Raw = append(bytes.Clone(bag.Raw), o.Raw...)
		}
		return buildDetachedCMS(t, &bag, oidSHA256, ecdsaSHA256, ecSign(payload), nil)
	}
	const valid, untrusted, expiredCert, malformed, unsupported, wrongSig = "valid", "untrusted_signer", "cert_expired", "malformed", "unsupported_alg", "invalid_signature"

	// Who may issue certificates.
	between := func(name, expect string, inRoot []change, inInter ...change) {
		interKey := newKey()
		r := issue("Acme Root", rootKey.Public(), nil, rootKey, append([]change{ca}, inRoot...)...)
		inter := issue("Acme Files CA", interKey.Public(), r, rootKey, inInter...)
		add(name, r, sign(issue("Acme Files", leafKey.Public(), inter, interKey), inter), expect)
	}
	between("between_without_basic_constraints", untrusted, nil, uses(x509.KeyUsageCertSign))
	between("between_that_is_no_authority", untrusted, nil, func(c *x509.Certificate) { c.BasicConstraintsValid = true })
	between("between_not_for_certificates", untrusted, nil, ca, uses(x509.KeyUsageDigitalSignature))
	between("between_without_key_usage", valid, nil, ca, uses(0))
	between("root_not_for_certificates", untrusted, []change{uses(x509.KeyUsageCRLSign)}, ca)
	between("expired_between", expiredCert, nil, ca, expired)
	between("expired_root", expiredCert, []change{expired}, ca)
	between("root_allows_one_between", valid, []change{func(c *x509.Certificate) { c.MaxPathLen = 1 }}, ca)
	{
		oneKey, twoKey := newKey(), newKey()
		r := issue("Acme Root", rootKey.Public(), nil, rootKey, ca, func(c *x509.Certificate) { c.MaxPathLen = 1 })
		one := issue("Acme One", oneKey.Public(), r, rootKey, ca)
		two := issue("Acme Two", twoKey.Public(), one, oneKey, ca)
		add("root_allows_one_between_and_there_are_two", r, sign(issue("Acme Files", leafKey.Public(), two, twoKey), two, one), untrusted)
	}

	// What the signer's certificate is for.
	for _, c := range []struct {
		name, expect string
		use          x509.KeyUsage
	}{
		{"signer_for_signatures", valid, x509.KeyUsageDigitalSignature},
		{"signer_for_commitments", valid, x509.KeyUsageContentCommitment},
		{"signer_for_encryption_only", untrusted, x509.KeyUsageKeyEncipherment},
	} {
		add(c.name, root, sign(issue("Acme Files", leafKey.Public(), root, rootKey, uses(c.use))), c.expect)
	}

	// Certificates that contradict themselves.
	leaf := issue("Acme Files", leafKey.Public(), root, rootKey)
	extension := pkix.Extension{Id: asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 99999, 1}, Value: []byte{5, 0}}
	twice := issue("Acme Files", leafKey.Public(), root, rootKey, func(c *x509.Certificate) { c.ExtraExtensions = []pkix.Extension{extension, extension} })
	add("certificate_with_an_extension_twice", root, sign(twice), malformed)
	unlike := *leaf
	oid := der(oidECDSAWithSHA256)
	at := bytes.LastIndex(leaf.Raw, oid)
	unlike.Raw = bytes.Clone(leaf.Raw)
	unlike.Raw[at+len(oid)-1]++ // ecdsa-with-SHA384, outside of what is signed
	add("certificate_with_two_signature_algorithms", root, sign(&unlike), malformed)

	// Name constraints.
	raw := func(id int, value []byte) change {
		return func(c *x509.Certificate) {
			c.ExtraExtensions = append(c.ExtraExtensions, pkix.Extension{Id: asn1.ObjectIdentifier{2, 5, 29, id}, Critical: true, Value: value})
		}
	}
	limited := func(name, expect string, inInter, inLeaf change) {
		interKey := newKey()
		inter := issue("Acme Limited CA", interKey.Public(), root, rootKey, ca, inInter)
		add(name, root, sign(issue("Acme Files", leafKey.Public(), inter, interKey, inLeaf), inter), expect)
	}
	none := func(*x509.Certificate) {}
	base := func(tag byte, value []byte) []byte { return node(0x30, node(tag, value)) }
	limited("constraints_in_the_wrong_order", malformed, raw(30, node(0x30, node(0xa1, base(0x82, []byte("a.example.test"))), node(0xa0, base(0x82, []byte("b.example.test"))))), none)
	limited("constraint_for_addresses_that_is_an_ip", malformed, raw(30, node(0x30, node(0xa0, base(0x86, []byte("192.0.2.1"))))), none)
	limited("constraint_with_a_mask_broken_in_a_byte", malformed, raw(30, node(0x30, node(0xa0, base(0x87, []byte{192, 0, 2, 0, 255, 255, 250, 0})))), none)
	permitMail := func(c *x509.Certificate) { c.PermittedEmailAddresses = []string{"example.test"} }
	mail := func(a string) change { return func(c *x509.Certificate) { c.EmailAddresses = []string{a} } }
	limited("mailbox_with_two_periods", untrusted, permitMail, mail("a..b@example.test"))
	limited("mailbox_with_two_ats", untrusted, permitMail, mail("a@b@example.test"))
	limited("quoted_mailbox_with_two_periods", valid, permitMail, mail(`"a..b"@example.test`))
	limited("address_with_a_port", valid, func(c *x509.Certificate) { c.PermittedURIDomains = []string{"example.test"} }, func(c *x509.Certificate) {
		c.URIs = []*url.URL{{Scheme: "https", Host: "files.example.test:8443", Path: "/"}}
	})

	// Signed attributes.
	attr := func(id asn1.ObjectIdentifier, values ...[]byte) []byte {
		return node(0x30, der(id), node(0x31, values...))
	}
	kind := attr(oidContentType, der(oidData))
	digest := attr(oidMessageDigest, der(sum[:]))
	signingTime := asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 5}
	withAttributes := func(name, expect string, attrs ...[]byte) {
		all := bytes.Join(attrs, nil)
		info := node(0x30, der(1), node(0x30, leaf.RawIssuer, der(leaf.SerialNumber)), node(0x30, der(oidSHA256)), node(0xa0, all),
			node(0x30, der(oidECDSAWithSHA256)), der(ecSign(node(0x31, all))))
		signed := node(0x30, der(1), node(0x31, node(0x30, der(oidSHA256))), node(0x30, der(oidData)), node(0xa0, leaf.Raw), node(0x31, info))
		add(name, root, node(0x30, der(oidSignedData), node(0xa0, signed)), expect)
	}
	withAttributes("attributes", valid, kind, digest)
	withAttributes("attributes_with_one_that_is_unknown", valid, kind, digest, attr(asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 99999, 2}, der("x")))
	withAttributes("attributes_without_a_digest", malformed, kind)
	withAttributes("attributes_without_a_type", malformed, digest)
	withAttributes("attributes_with_a_digest_twice", malformed, kind, digest, digest)
	withAttributes("attributes_with_a_type_twice", malformed, kind, kind, digest)
	withAttributes("attributes_with_two_digests_in_one", malformed, kind, attr(oidMessageDigest, der(sum[:]), der(sum[:])))
	withAttributes("attributes_for_another_type", malformed, attr(oidContentType, der(oidSignedData)), digest)
	withAttributes("attributes_with_a_time", valid, kind, digest, attr(signingTime, der(now)))

	// Algorithms.
	build := func(cert *x509.Certificate, alg pkix.AlgorithmIdentifier, sig []byte) []byte {
		return buildDetachedCMS(t, cert, oidSHA256, alg, sig, nil)
	}
	add("ecdsa_named_with_another_digest", root, build(leaf, pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 3}}, ecSign(payload)), unsupported)

	newRSA := func(bits int) *rsa.PrivateKey {
		k, err := rsa.GenerateKey(rand.Reader, bits)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	key := newRSA(2049)
	rsaLeaf := issue("Acme RSA", key.Public(), root, rootKey)
	pkcs1, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	must(err)
	rsaEncryption := pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 1}, Parameters: asn1.NullRawValue}
	add("rsa_pkcs1", root, build(rsaLeaf, rsaEncryption, pkcs1), valid)
	add("rsa_named_with_another_digest", root, build(rsaLeaf, pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 12}, Parameters: asn1.NullRawValue}, pkcs1), unsupported)
	// The same number for the arithmetic, and still not the signature.
	higher := new(big.Int).Add(new(big.Int).SetBytes(pkcs1), key.N)
	add("rsa_signature_plus_the_modulus", root, build(rsaLeaf, rsaEncryption, higher.FillBytes(make([]byte, key.Size()))), wrongSig)

	sha256ID := pkix.AlgorithmIdentifier{Algorithm: oidSHA256}
	hashField := node(0xa0, der(sha256ID))
	maskField := node(0xa1, der(pkix.AlgorithmIdentifier{Algorithm: oidMGF1, Parameters: asn1.RawValue{FullBytes: der(sha256ID)}}))
	saltField := node(0xa2, der(32))
	pss := func(fields ...[]byte) pkix.AlgorithmIdentifier {
		return pkix.AlgorithmIdentifier{Algorithm: oidRSASSAPSS, Parameters: asn1.RawValue{FullBytes: node(0x30, fields...)}}
	}
	// The padding of RFC 8017, 9.1.1, with a change before the private key is used.
	padded := func(change func(m *big.Int, bits int)) []byte {
		bits := key.N.BitLen() - 1
		for {
			salt := make([]byte, 32)
			_, err := rand.Read(salt)
			must(err)
			h := sha256.Sum256(append(append(make([]byte, 8), sum[:]...), salt...))
			block := make([]byte, (bits+7)/8-len(h)-1)
			block[len(block)-len(salt)-1] = 1
			copy(block[len(block)-len(salt):], salt)
			for i := 0; i*len(h) < len(block); i++ {
				mask := sha256.Sum256(binary.BigEndian.AppendUint32(bytes.Clone(h[:]), uint32(i)))
				for j, b := range mask {
					if at := i*len(h) + j; at < len(block) {
						block[at] ^= b
					}
				}
			}
			block[0] &= 0xff >> (8*((bits+7)/8) - bits)
			m := new(big.Int).SetBytes(append(append(block, h[:]...), 0xbc))
			change(m, bits)
			if m.Cmp(key.N) < 0 {
				return new(big.Int).Exp(m, key.D, key.N).FillBytes(make([]byte, key.Size()))
			}
		}
	}
	same := func(*big.Int, int) {}
	add("pss_padding", root, build(rsaLeaf, pss(hashField, maskField, saltField), padded(same)), valid)
	add("pss_padding_with_another_end", root, build(rsaLeaf, pss(hashField, maskField, saltField), padded(func(m *big.Int, _ int) { m.SetBit(m, 0, 1) })), wrongSig)
	add("pss_padding_with_a_byte_before_it", root, build(rsaLeaf, pss(hashField, maskField, saltField), padded(func(m *big.Int, bits int) { m.SetBit(m, bits, 1) })), wrongSig)
	add("pss_with_another_trailer", root, build(rsaLeaf, pss(hashField, maskField, saltField, node(0xa3, der(2))), padded(same)), unsupported)
	key = newRSA(2048)
	rsaLeaf = issue("Acme RSA", key.Public(), root, rootKey)
	add("pss_padding_with_an_unused_bit", root, build(rsaLeaf, pss(hashField, maskField, saltField), padded(func(m *big.Int, bits int) { m.SetBit(m, bits, 1) })), wrongSig)

	b, err := json.MarshalIndent(v, "", "  ")
	must(err)
	path := filepath.Join(filepath.Dir(conformance.ModuleDir(t)), "conformance", filepath.FromSlash(cmsRulesVector))
	must(os.WriteFile(path, append(b, '\n'), 0o644))
	t.Logf("%d cases", len(v.Cases))
}
