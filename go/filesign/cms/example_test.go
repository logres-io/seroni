package cms_test

import (
	"crypto/x509"
	"fmt"
	"io"

	"seroni.logres.io/go/filesign/cms"
)

// VerifyDetached checks a partner's detached CMS signature (.p7s) against the file it signs.
// Trust is explicit: the partner's pinned certificate (for SAP, the STRUST certificate) or a CA
// pool, never the operating system's roots.
func ExampleVerifyDetached() {
	verify := func(sig []byte, payload io.Reader, pem []byte) error {
		certs, err := cms.ParseCertificatesPEM(pem)
		if err != nil {
			return err
		}
		v, err := cms.VerifyDetached(sig, payload, cms.VerifyOptions{PinnedCerts: certs})
		if err != nil {
			fmt.Println("refused:", cms.ReasonOf(err))
			return err
		}
		fmt.Println(v.Signer.Subject.CommonName, v.CertSHA256, v.DigestAlg, v.SignatureAlg)
		return nil
	}
	_ = verify
}

// VerifyAttached checks an attached .p7m and returns the payload it carries.
func ExampleVerifyAttached() {
	verify := func(p7m []byte, roots *x509.CertPool) ([]byte, error) {
		_, payload, err := cms.VerifyAttached(p7m, cms.VerifyOptions{
			Roots:             roots,
			AllowedCertSHA256: []string{"3b1f..."},
			MaxAttachedBytes:  8 << 20,
		})
		return payload, err
	}
	_ = verify
}

// A refusal is a VerificationError with a stable Reason, which ReasonOf extracts.
func ExampleReasonOf() {
	_, _, err := cms.VerifyAttached([]byte("not a cms envelope"), cms.VerifyOptions{})
	fmt.Println(cms.ReasonOf(err) != "")
	// Output: true
}
