package authtest_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/authtest"
	"seroni.logres.io/go/fwtest"
)

// Provider is a real OIDC provider on a local test server: discovery, keys, /oauth/authorize that
// signs the configured user in at once, and /oauth/token. Point the application's auth.issuer at
// Issuer, or verify the tokens it mints with auth.PlatformTokens, as here.
func ExampleStart() {
	clock := fwtest.NewClock(time.Date(2026, 10, 13, 8, 0, 0, 0, time.UTC))
	idp := authtest.Start(clock)
	defer idp.Close()
	idp.Client("shipping-web", "secret", "https://shipping.acme.example/auth/callback")
	idp.SignInAs(map[string]any{"sub": "prn_1", "roles": []string{"shipping:dispatcher"}})

	tokens, err := auth.NewPlatformTokens(idp.Issuer(), 5*time.Second, clock, nil, auth.AllowPlainHTTP())
	if err != nil {
		panic(err)
	}
	res := tokens.Verify(context.Background(), idp.AccessToken(nil))
	_, valid := res.(auth.Valid)
	fmt.Println(valid)
	// Output: true
}

// A FieldDevice is a test device whose key signs DPoP proofs, and Provider.FieldTokenFor mints a
// field-worker token bound to it; NonceFrom reads the nonce a response asked the client to use.
func ExampleNewFieldDevice() {
	clock := fwtest.NewClock(time.Date(2026, 10, 13, 8, 0, 0, 0, time.UTC))
	idp := authtest.Start(clock)
	defer idp.Close()
	device := authtest.NewFieldDevice(authtest.DeviceClock(clock))
	token := idp.FieldTokenFor(device, nil)
	proof := device.Proof("POST", "https://shipping.acme.example/api/gate/open", "", token,
		authtest.ProofJTI("proof-1"))
	fmt.Println(token != "", proof != "", device.JKT() != "")
	// Output: true true true
}
