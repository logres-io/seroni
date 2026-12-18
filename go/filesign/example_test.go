package filesign_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"seroni.logres.io/go/filesign"
)

var issued = time.Date(2026, 11, 1, 8, 0, 0, 0, time.UTC)

// SignFile signs one streamed file with every key given; VerifyFile checks the manifest and
// streams the file again to verify its size and digests. The manifest is what travels beside the file.
func ExampleSignFile() {
	key, err := filesign.GenerateEd25519Key("orders-2026")
	if err != nil {
		fmt.Println(err)
		return
	}
	csv := "order,qty\n1001,4\n"
	_, manifest, err := filesign.SignFile([]*filesign.SigningKey{key}, "orders.csv", "text/csv",
		strings.NewReader(csv), filesign.SignOptions{Issuer: "acme-orders", IssuedAt: issued, Purpose: "export"})
	if err != nil {
		fmt.Println(err)
		return
	}
	keys, _ := filesign.KeySetFromSigners(key)
	opts := filesign.VerifyOptions{ExpectedIssuer: "acme-orders", ExpectedPurpose: "export"}
	v, err := filesign.VerifyFile(context.Background(), keys, manifest, "orders.csv", strings.NewReader(csv), opts)
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(err, v.Payload.Issuer, v.Signatures[0].Alg, v.Hybrid)

	_, err = filesign.VerifyFile(context.Background(), keys, manifest, "orders.csv", strings.NewReader(csv+"x"), opts)
	fmt.Println(filesign.ReasonOf(err))
	// Output:
	// <nil> acme-orders EdDSA false
	// size_mismatch
}

// WriteSignedZip streams files into a ZIP with the signed manifest inside it; VerifySignedZipBytes
// checks the whole bundle, including that no unsigned entry was added.
func ExampleWriteSignedZip() {
	key, _ := filesign.GenerateEd25519Key("orders-2026")
	var zip bytes.Buffer
	_, _, err := filesign.WriteSignedZip(&zip, []*filesign.SigningKey{key}, []filesign.FileInput{
		{Path: "orders.csv", ContentType: "text/csv", Reader: strings.NewReader("order,qty\n1001,4\n")},
		{Path: "lines/1001.json", ContentType: "application/json", Reader: strings.NewReader(`{"sku":"A1"}`)},
	}, filesign.SignOptions{Issuer: "acme-orders", IssuedAt: issued})
	if err != nil {
		fmt.Println(err)
		return
	}
	keys, _ := filesign.KeySetFromSigners(key)
	v, err := filesign.VerifySignedZipBytes(context.Background(), zip.Bytes(), keys, filesign.VerifyOptions{})
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(err, len(v.Payload.Files), filesign.ZipManifestPath)
	// Output: <nil> 2 META-INF/signature.fcsig.json
}

// SignFiles signs several files in a detached manifest; VerifyFiles opens each listed file in turn.
func ExampleSignFiles() {
	key, _ := filesign.GenerateEd25519Key("orders-2026")
	files := map[string]string{"a.txt": "alpha", "b.txt": "bravo"}
	inputs := []filesign.FileInput{
		{Path: "a.txt", Reader: strings.NewReader(files["a.txt"])},
		{Path: "b.txt", Reader: strings.NewReader(files["b.txt"])},
	}
	_, manifest, err := filesign.SignFiles([]*filesign.SigningKey{key}, inputs,
		filesign.SignOptions{Issuer: "acme-orders", IssuedAt: issued, Metadata: map[string]string{"batch": "7"}})
	if err != nil {
		fmt.Println(err)
		return
	}
	keys, _ := filesign.KeySetFromSigners(key)
	v, err := filesign.VerifyFiles(context.Background(), keys, manifest,
		func(path string) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(files[path])), nil },
		filesign.VerifyOptions{})
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(err, v.Payload.Metadata["batch"])
	// Output: <nil> 7
}

// DigestReader and SignDigests split hashing from signing, for a file that is hashed while it is
// being written; VerifyEnvelope checks the manifest alone.
func ExampleSignDigests() {
	key, _ := filesign.GenerateEd25519Key("orders-2026")
	d, err := filesign.DigestReader("orders.csv", "text/csv", strings.NewReader("order,qty\n"))
	if err != nil {
		fmt.Println(err)
		return
	}
	env, manifest, err := filesign.SignDigests([]*filesign.SigningKey{key}, []filesign.FileDigest{d},
		filesign.SignOptions{Issuer: "acme-orders", IssuedAt: issued})
	if err != nil {
		fmt.Println(err)
		return
	}
	keys, _ := filesign.KeySetFromSigners(key)
	_, err = filesign.VerifyEnvelope(context.Background(), keys, manifest,
		filesign.VerifyOptions{ExpectedIssuer: "acme-orders", MaxAge: 24 * time.Hour, Now: issued.Add(time.Hour)})
	parsed, _, perr := filesign.ParseEnvelope(manifest)
	if perr != nil {
		fmt.Println(perr)
		return
	}
	fmt.Println(err, env.Version == filesign.Version, parsed.Signatures[0].KID, d.SizeBytes)
	// Output: <nil> true orders-2026 10
}

// A hybrid signature carries a classical and a post-quantum signature; the verifier chooses the
// policy it requires.
func ExampleParsePolicy() {
	classical, _ := filesign.GenerateEd25519Key("classical")
	pq, _ := filesign.GenerateMLDSA65Key("pq")
	_, manifest, err := filesign.SignFile([]*filesign.SigningKey{classical, pq}, "orders.csv", "text/csv",
		strings.NewReader("order,qty\n"), filesign.SignOptions{Issuer: "acme-orders", IssuedAt: issued})
	if err != nil {
		fmt.Println(err)
		return
	}
	keys, _ := filesign.KeySetFromSigners(classical, pq)
	policy, _ := filesign.ParsePolicy("hybrid")
	v, err := filesign.VerifyEnvelope(context.Background(), keys, manifest, filesign.VerifyOptions{Policy: policy})
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(policy, err, v.Hybrid, len(v.Signatures))
	// Output: hybrid <nil> true 2
}

// GenerateRSAKey and the New...SigningKey constructors make the other key kinds; a key is stored
// as PKCS#8 PEM and read back with ParsePrivateKeyPEM.
func ExampleParsePrivateKeyPEM() {
	key, err := filesign.GenerateEd25519Key("orders-2026")
	if err != nil {
		fmt.Println(err)
		return
	}
	pem, err := key.MarshalPrivateKeyPEM()
	if err != nil {
		fmt.Println(err)
		return
	}
	again, err := filesign.ParsePrivateKeyPEM("orders-2026", pem)
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(err, again.KID, again.Alg, filesign.ValidateKID(again.KID), filesign.ValidatePath("lines/1001.json"))
	rsa, err := filesign.GenerateRSAKey("legacy", 2048)
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(err, rsa.Alg == filesign.AlgRS256)
	// Output:
	// <nil> orders-2026 EdDSA <nil> <nil>
	// <nil> true
}

// A KeySet is the public keys a verifier trusts; it round-trips through the JWKS document that
// ServeKeysHandler serves at WellKnownKeysPath, and NewJWKSFetcher reads from a partner.
func ExampleKeySet() {
	key, _ := filesign.GenerateEd25519Key("orders-2026")
	set, err := filesign.KeySetFromSigners(key)
	if err != nil {
		fmt.Println(err)
		return
	}
	jwks, err := set.MarshalJWKS()
	if err != nil {
		fmt.Println(err)
		return
	}
	parsed, err := filesign.ParseJWKS(jwks)
	if err != nil {
		fmt.Println(err)
		return
	}
	pub, err := parsed.Key(context.Background(), "orders-2026")
	if err != nil || pub == nil {
		fmt.Println("key not found", err)
		return
	}
	fmt.Println(err, pub.KID, pub.Alg, filesign.WellKnownKeysPath)

	srv := httptest.NewServer(filesign.ServeKeysHandler(set))
	defer srv.Close()
	fetcher := filesign.NewJWKSFetcher(srv.URL+filesign.WellKnownKeysPath, srv.Client())
	fetched, err := fetcher.Key(context.Background(), "orders-2026")
	if err != nil || fetched == nil {
		fmt.Println("key not found", err)
		return
	}
	fmt.Println(err, fetched.KID)
	// Output:
	// <nil> orders-2026 EdDSA /.well-known/file-signing-keys.json
	// <nil> orders-2026
}

// NewKeySet and PublicKey pin a partner's keys given as JWKs.
func ExampleNewKeySet() {
	key, err := filesign.GenerateEd25519Key("partner-1")
	if err != nil {
		fmt.Println(err)
		return
	}
	partnerKey := key.Public()
	if partnerKey == nil {
		return
	}
	pub, err := filesign.ParseJWK(partnerKey.JWK())
	if err != nil {
		fmt.Println(err)
		return
	}
	set, err := filesign.NewKeySet(pub)
	if err != nil {
		fmt.Println(err)
		return
	}
	other, err := filesign.GenerateEd25519Key("partner-2")
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(err, set.Add(other.Public()))
	// Output: <nil> <nil>
}

// For a signed HTTP download, the digest and the manifest go in response headers; a client reads
// them back with ParseManifestHeader.
func ExampleSetDownloadHeaders() {
	key, _ := filesign.GenerateEd25519Key("orders-2026")
	body := "order,qty\n1001,4\n"
	_, manifest, _ := filesign.SignFile([]*filesign.SigningKey{key}, "orders.csv", "text/csv",
		strings.NewReader(body), filesign.SignOptions{Issuer: "acme-orders", IssuedAt: issued})
	fd, _ := filesign.DigestReader("orders.csv", "text/csv", strings.NewReader(body))

	h := http.Header{}
	if err := filesign.SetDownloadHeaders(h, fd, manifest); err != nil {
		fmt.Println(err)
		return
	}
	raw, err := filesign.ParseManifestHeader(h.Get(filesign.HeaderSignatureManifest))
	fmt.Println(err, bytes.Equal(raw, manifest), h.Get(filesign.HeaderContentDigest) != "")

	s256, s512, size, _ := filesign.HashReader(strings.NewReader(body))
	header, err := filesign.ManifestHeader(manifest)
	fmt.Println(filesign.ContentDigestHeader(s256, s512) != "", size, header != "", err)
	// Output:
	// <nil> true true
	// true 17 true <nil>
}

// A verification failure is a VerificationError with a stable Reason.
func ExampleReasonOf() {
	key, _ := filesign.GenerateEd25519Key("orders-2026")
	_, manifest, _ := filesign.SignFile([]*filesign.SigningKey{key}, "orders.csv", "text/csv",
		strings.NewReader("x"), filesign.SignOptions{Issuer: "acme-orders", IssuedAt: issued, ClientID: "acme"})
	keys, _ := filesign.KeySetFromSigners(key)
	_, err := filesign.VerifyEnvelope(context.Background(), keys, manifest, filesign.VerifyOptions{ExpectedClientID: "globex"})
	fmt.Println(filesign.ReasonOf(err) == filesign.ReasonClientMismatch, filesign.ReasonOf(err))
	// Output: true client_mismatch
}
