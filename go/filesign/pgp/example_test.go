package pgp_test

import (
	"fmt"
	"io"

	"seroni.logres.io/go/filesign/pgp"
)

// ParseKeyRing reads a partner's pinned public key; VerifyDetached checks their detached
// signature (.asc or .sig) against the streamed payload. AllowedFingerprints pins the primary key.
func ExampleVerifyDetached() {
	verify := func(publicKey, sig []byte, payload io.Reader) error {
		ring, err := pgp.ParseKeyRing(publicKey)
		if err != nil {
			return err
		}
		v, err := pgp.VerifyDetached(sig, payload, pgp.VerifyOptions{
			KeyRing:             ring,
			AllowedFingerprints: []string{"0123456789ABCDEF0123456789ABCDEF01234567"},
		})
		if err != nil {
			fmt.Println("refused:", pgp.ReasonOf(err))
			return err
		}
		fmt.Println(v.Fingerprint, v.Identities)
		return nil
	}
	_ = verify
}

// VerifyInline checks a clearsigned or binary signed message and returns the verified payload.
func ExampleVerifyInline() {
	verify := func(signed []byte, opts pgp.VerifyOptions) ([]byte, error) {
		_, payload, err := pgp.VerifyInline(signed, opts)
		return payload, err
	}
	_ = verify
}

// A refusal is a VerificationError with a stable Reason, which ReasonOf extracts.
func ExampleReasonOf() {
	_, _, err := pgp.VerifyInline([]byte("not a signed message"), pgp.VerifyOptions{})
	fmt.Println(pgp.ReasonOf(err) != "")
	// Output: true
}
