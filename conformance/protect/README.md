# Data-protection vectors

The conformance vectors of the [data-protection contract](../../docs/contracts/data-protection.md)
(sections 4, 6 and 8). Plain JSON, for every implementation (Go and Java). Each file opens with `description` (the setup and how to read a case) and `howToRun`.

| File | What |
|---|---|
| `seal.json` | `seal`: a key ring, a client, a field, a nonce and a plaintext, and the exact sealed text `fwp1.<kid>.<data>`. `open`: what a client's secret holds, the client and field the caller opens for, and a stored text; the outcome is `opened` (with the plaintext), `erased` or `malformed`: a text moved to another client or field, an altered text, a retired or destroyed key, and every way a text can fail to be a sealed text |
| `index.json` | a key ring, a field and a normalised plaintext, and the equality-index values `<kid>.<data>` under every key of the ring |
| `keyrings.json` | a secret's text and what it is read as: a ring (with its kids), the erasure marker (with its instant when it has one), or refused |

**The keys in these files are test keys**, published on purpose so that every implementation seals
and opens the same bytes: `k1` is the bytes `0x00` to `0x1f`, `k0` `0x20` to `0x3f`, `k2` `0x40` to
`0x5f`. Never configure them anywhere real.

**The nonce.** A seal case pins the nonce, which no public API allows: an implementation needs a
hook that only its own tests can reach. Everywhere else the nonce is random.

Written on 2026-12-03 by a stand-alone Go program that implements section 4 directly on the
standard library (HKDF-SHA-256, AES-256-GCM, HMAC-SHA-256), independently of `go/protect`, so that
the package passing them is a cross-check and not a tautology. The Go runner is
`go/protect/vectors_test.go` and the Java runner
`framework-protect/src/test/java/io/flowcatalyst/framework/protect/ProtectVectorsTest.java`; each runs
every case through the built module.

The two "leading byte order mark" cases were added on 2026-12-17 with the TypeScript package and checked by `go/protect`.
