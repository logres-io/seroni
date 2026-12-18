---
name: flowcatalyst-protected-field
description: Use when storing personal data in an application built on the FlowCatalyst framework (Go `protect`, Java `seroni-core` `Protector`, Rust `seroni-protect` `Protector`, TypeScript `@seroni/protect` `Protector`), which means encrypting a field such as a name, an address, contact details or an identity or account number with a key per client, finding a row by a protected value, showing the value after a permission check, or erasing a client's data. Covers what to protect and what to leave plain, sealing and opening, equality search, every failure, erasure, and what must never be done with a plaintext or the key.
---

# Protecting a field

A **protected field** is stored as ciphertext that only its client's key opens. While the program
holds the plaintext it holds it in `protect.Value` (Java, Rust and TypeScript `ProtectedValue`), which cannot be
printed, logged or encoded as JSON. Destroying a client's key makes every protected value of that
client unreadable in the database, in every replica and in every backup, without touching a row.

Go `protect`, Java `seroni-core` (`Protector`), Rust `seroni-protect` (`Protector`) and TypeScript
`@seroni/protect` (`Protector`) share the stored form: any one opens what another sealed. Go names
are used below; the others are under "In Java, Rust and TypeScript".

Full page: <https://docs.logres.io/framework/core/data-protection/>.
The key is a per-client secret: <https://docs.logres.io/framework/core/secrets/>.

## Protect it or not

| The field | Do |
|---|---|
| Identifies a person, or harms them if disclosed, and is only stored and shown: a name, an address, contact details, an identity or account number, free text about a person | protect it |
| Is also looked up by its exact value ("the customer with this identity number") | protect it, and store an index value beside it (see the rules) |
| Is filtered by range, sorted, joined on or aggregated | a plain indexed column: ciphertext cannot be compared or ordered |
| An id, a status, an amount, a timestamp | plain: queries run on them |
| A credential of a client's system (a password, an API key) | the secrets module, not this: only a reference to it is stored |

Protecting a field does not replace the permission check: anyone the application opens the value for
sees it.

## Before you start

1. Find `protect.Declare` and `protect.Build` in the application (Java `Protector.declare`, Rust
   `ProtectModule` and `Protector::builder`, TypeScript `ProtectModule` and its `build`). A new field is one more declared field. `Build` takes
   the secrets resolver holding the clients' keys and a shared lock store.
2. Choose the label: lower-case words joined by dots (`customer.identity-number`), at most 100
   characters, unique in the application. Renaming the column later does not rename the field.
3. Add a text column for the sealed text. It is longer than the value: allow the value plus 28
   bytes, and a third more for the encoding. A searched field gets a second, indexed text column.
4. For a searched field decide what counts as equal (trimmed, lower-cased) and give it as
   `protect.Normalise` (Rust `ProtectedField::with_normalise`, TypeScript `withNormalise`).

Fields are package-level values, declared once. From the framework's tests:

```go
var (
	IdentityNumber = protect.NewField("customer.identity-number", protect.Normalise(strings.TrimSpace))
	Email          = protect.NewField("customer.email", protect.Normalise(func(v string) string {
		return strings.ToLower(strings.TrimSpace(v))
	}))
	Name = protect.NewField("customer.name")
)
```

Seal where you write the row, open where you read it (`r.p` is the `*protect.Protector`):

```go
sealed, err := r.p.Seal(t.Context(), cx, IdentityNumber, protect.NewValue(number))
if err != nil {
	t.Fatal(err)
}
opening, err := r.p.Open(t.Context(), cx, IdentityNumber, sealed)
if err != nil {
	t.Fatal(err)
}
switch o := opening.(type) {
case protect.Opened:
	if o.Value.Reveal() != number {
		t.Fatal("another value came back")
	}
case protect.Erased:
	t.Fatal("erased")
}
```

## Handling each outcome

| Outcome | Means | Do |
|---|---|---|
| `protect.Opened` (Rust `OpenOutcome::Plain`, TypeScript kind `opened`) | the value | call `Reveal` / `reveal` only after the permission check |
| `protect.Erased` (Rust `OpenOutcome::Erased`, TypeScript kind `erased`) | client's key destroyed or absent | show as erased: an expected outcome, not an error or `500` |
| `protect.ErrErased` (`ProtectError::Erased`) | client's key was destroyed | refuse the write |
| `protect.ErrNoKey` (`ProtectError::NoKey`) | no key and store is read-only | store nothing; an operator provisions the key |
| `protect.ErrUnavailable` (`ProtectError::Unavailable`) | key could not be read/created now | answer `503` or retry; store nothing |
| `protect.ErrMalformed` (`ProtectError::Malformed`) | not sealed text of this field/client | a defect or tampering: treat it as one |

Test Go errors with `errors.Is`; match `ProtectError` variants in Rust; in TypeScript the error's
`kind` (`no-key`, `erased`, `unavailable`, `malformed`, `read-only`).

## Rules

- **Never change a label, a `Normalise` function or `protect.KeyRef` (Rust `KeyRef`) once data
  exists.** The label is bound into every sealed text and the function decides every index value:
  old rows stop opening or stop matching.
- **Store what `Seal` returns, and hold a plaintext only in `protect.Value` (`ProtectedValue`).** A
  request's string is wrapped at once; a struct holding that value then cannot leak it.
- **`Reveal` / `reveal` is called after the permission check, into a response's plain string, and
  nowhere else.** Never into a log line, a span, an error text, an event, an audit row or a metric
  label: the type cannot follow the string once it is out.
- **When sealing fails, store nothing.** Never the plaintext instead: one fallback undoes the
  module.
- **The client is always the `Context`'s.** Use one form of the client id (the platform's `clt_...`
  id or the identifier, not both) wherever protected data is touched: the id is bound into every
  sealed text, and a value sealed under one form does not open under the other.
- **Search by equality only.** Store `Index` / `index` in an indexed column of its own and match it
  against `SearchValues` / `search_values` with `= ANY`: it returns one value per key the client
  has, so rows indexed before a rotation are still found. Never search by the sealed text.
- **Do not index a field with few possible values** (a gender, a yes or no). Equal values have equal
  index values within a client, so the column shows how often each occurs.
- **An event or an audit row carries the sealed text or nothing.** A plaintext that left the
  database is outside erasure.
- **Another application reads a value through the owner's API, by the record's id.** Never hand out
  the key, and never build an endpoint that opens any sealed text it is given: the permission check
  must be the owner's, on a record it knows.
- **Never write, overwrite or delete the `data-key` secret from application code**, and do not use
  `secrets.Resolver.Put` (Rust `SecretsResolver::put`) for anything else. The module creates a key
  on first protected write and `Destroy` / `destroy` replaces it with a marker; an overwritten key
  makes data unreadable for good. Removing a marker and rotating a ring are an operator's acts.
- **Build with a shared lock store** (`dblock` or `redislock`; Rust `ProtectorBuilder::locks`),
  never the memory lock outside tests: two replicas could otherwise overwrite each other's new key.
  The memory secret store (`secrets.Memory`, `MemorySecretStore`) is refused unless `APP_ENV` is
  `local` or `test`.
- **Erasure has an order.** Export what must be kept, wait as long as promised (until then erasure
  can still be called off), call `Destroy` / `destroy` as the first step of the purge, then delete
  rows and index values. Record both `At` and `CompleteAfter` from the result, and tell the client
  the second.
- **Re-seal rows before removing a key from a ring** (`NeedsReseal` / `needs_reseal`, then
  `Open`/`Seal`/`Index` or Rust `Protector::re_seal`): rows under a removed key read as erased.
- **Do not add another crypto library, a key service, a KMS driver or a key per record.**

## In Java, Rust and TypeScript

- **Java**: `Protector.declare(app)` beside `SecretResolver.declare(app)` and `Locks.declare(app)`,
  then `Protector.builder(boot, secrets).fields(...).locks(lockStore).build()`. Fields are
  `ProtectedField.of(label, String::strip)`; calls are `seal`, `open`, `index`, `searchValues`,
  `needsReseal`, `destroy`. `open` returns `Opening.Opened` or `Opening.Erased`; failures are
  `ProtectException` (`kind()` is `NO_KEY`, `ERASED`, `UNAVAILABLE`, `MALFORMED`, `READ_ONLY`).
  Tests use `SecretStores.memory(new MemorySecretStore())`.
- **Rust (`seroni-protect`)**: `app.module(ProtectModule)` and
  `Protector::builder(resolver).fields(...).locks(&locks).build(boot)`. Declare fields with
  `ProtectedField::new` / `ProtectedField::with_normalise`, wrap plaintexts in
  `ProtectedValue::new` (zeroized on drop), and call `Protector::{seal, open, index, search_values,
  needs_reseal, re_seal, destroy}`. `open` returns `OpenOutcome::Plain` or `OpenOutcome::Erased`.
- **TypeScript (`@seroni/protect`)**: `app.module(ProtectModule)`, then its
  `build(boot, { fields, resolver, locks })`. Fields are `new ProtectedField(label, { normalise })`
  (or `withNormalise`), plaintexts `new ProtectedValue(text)`; calls are `seal`, `open`, `index`,
  `searchValues`, `needsReseal`, `reSeal`, `destroy`, each answering a `Result`. `open` gives an
  outcome of kind `opened` (its `value`) or `erased`. Tests use `memoryKeyStore()`.

## When you are done

- The tests build the module over the memory secret and lock stores, with `APP_ENV` set to `test`.
- A test shows a record of a client whose key was destroyed as erased, not as an error.
- A test finds a row by a value written with other spacing or capitals, where the field is searched.
- Every call of `Reveal` / `reveal` in the change sits after a permission check and fills a response.
- No log line, span, event or audit row in the change carries a revealed value.
- The migration adds the text column, and the indexed column for a searched field.
