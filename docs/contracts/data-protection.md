# Contract: data protection

Status: **built in Go 2026-12-03** (`go/protect`; the key is written through `go/secrets` and the
platform driver in `go/flowcatalyst`; section 16) for plan item N6, on the owner's go-ahead of the
same day; **built in Java 2026-12-04** (`framework-protect`; section 17); built in Rust (`seroni-protect`) and in
TypeScript 2026-12-17 (`@seroni/protect`), both passing `conformance/protect/`. Seven owner rulings are in (section 13); the other points this contract
decides are listed there for the owner to confirm, with the points the build added (16 to 24).
Security-sensitive: read the threat model (section 2) before changing anything here.

An application holds data about people on behalf of its clients: names, addresses, identity numbers,
bank details. Three things are asked of it sooner or later. A copy of the database (a backup, a
dump on a laptop, a replica in the wrong account) must not hand that data to whoever holds the copy.
A value of that kind must not end up in a log line, a trace or an error message. And when a client
leaves, its data must be gone, including from backups nobody can edit.

This contract gives an application four things, and takes the key custody it needs from what
already exists:

1. **Field-level encryption with a key per client.** A protected field is stored as ciphertext that
   only that client's key opens.
2. **A value type that cannot be printed or logged.**
3. **A keyed hash for equality search**, so that "find the customer with this identity number" does
   not need the plaintext in an index.
4. **Erasure by destroying a client's key**, which makes every ciphertext of that client unreadable
   wherever it lies, with an honest statement of when that is complete.

## 1. Who holds the key

**Owner ruling 1 (2026-12-03):** the framework builds no key service. A client's key is a
**per-client secret**, resolved through the per-client secrets the framework already has
([secrets](secrets.md); the `platform` driver of [platform-config](platform-config.md) section 3).
On the platform a per-client secret is either a **reference** to AWS Secrets Manager or Parameter
Store, which the platform resolves each time it hands the secret out, or a **value the platform
stores encrypted**. Both are existing platform features.

| Where the key lies | Protects against | Does not protect against | Use it |
|---|---|---|---|
| A reference to AWS Secrets Manager or Parameter Store | A copy of the application's database; a copy of the platform's database | Someone who holds the platform's AWS role, or the application's service-account credential | Production, and any client with a contractual erasure duty |
| A value the platform stores encrypted | A copy of the application's database | A compromise of the platform (it holds the encrypted key and the means to open it) | The default, and for clients without an AWS secret set up |
| The `env` or `file` secret driver | Nothing beyond the host | | `local` and `test` |

The application's service account already may reveal only its own application's secrets for the
clients it serves, and the platform's allow-list can bind a reference to the application and the
client (`aws-sm://<env>/{app}/{client}/`). Nothing new is needed for confinement.

## 2. Threat model

Assets: the plaintext of protected fields, and each client's key.

| Threat | Mitigation |
|---|---|
| A copy of the application's database or of its backup | Protected fields are ciphertext. The key is never in the application's database, configuration or logs |
| A ciphertext copied from one client's row to another's, or from one field to another (to read it through a field the attacker may see) | The client and the field are bound into every ciphertext as associated data; opening it for another client or field never returns the plaintext (it is *malformed*, or *erased* when the other client has no key of that `kid`: section 4) |
| A value reaches a log line, a span, an error message or a JSON response by accident | The value type redacts itself in every formatting and logging path and refuses to be serialised; the plaintext is taken out with one named call |
| One client's key opens another client's data | One key per client; the client of every seal and open comes from the caller's `Context`, never from the stored value |
| An index of a hashed field is used to guess values (a dictionary of identity numbers) | The hash is keyed with a key derived from the client's key, so a dictionary must be built per client and needs the key. Equal values still look equal within a client: section 6 says where that is not acceptable |
| A key is used for too many values | A key of its own is derived per field; AES-GCM with a random nonce is limited to 2^32 values per derived key, and section 7's rotation is the remedy long before that |
| Ciphertext is altered | AES-GCM authenticates it; an altered value fails to open and is never returned in part |
| The key store cannot be reached | Seal and open fail as *unavailable*. Nothing is ever stored or returned in plaintext as a fallback |

Out of scope: a compromised application process (it holds keys in memory while it works), the
platform's or AWS's own access control, wiping values from memory, and hiding from a database
administrator which rows changed and when.

## 3. Protected fields

A protected field is **declared in code**: a label `[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+` of at most
100 characters, such as `customer.identity-number`, unique in the application. The label is part of
the ciphertext's binding, so it never changes once data is stored under it; renaming a column does
not rename the field. A field that was not declared cannot be sealed or opened.

A protected value is **text**: it is sealed and hashed as its UTF-8 bytes, so that a replica in one
language reads what a replica in the other wrote. A value that is not valid UTF-8 is refused before
anything is sealed, and a sealed text that opens to bytes that are not UTF-8 is *malformed*. The
empty text is a value like any other.

What to protect, and what not:

- Protect values that identify or harm a person if disclosed and that the application only stores
  and shows: names, addresses, contact details, identity and account numbers, free text about a
  person.
- Do **not** protect a field the application filters by range, sorts, joins on or aggregates:
  ciphertext cannot do that, and the capability guidance (real indexed columns for query predicates)
  still applies. Equality search works through section 6. Do not protect ids, statuses, amounts and
  timestamps.
- Protecting a field does not replace the permission check that decides who may read it.

## 4. The stored form

Algorithms, fixed for version 1; the standard library of both languages has all of them.

- The client's secret holds a **key ring**: 1 to 16 entries `<kid>:<base64url of 32 random
  bytes>`, separated by commas, the current key first. `kid` is `[a-z0-9]{1,16}`, distinct within
  the ring, and never `erased` (a secret that starts with `erased:` is the marker of section 8, and
  the marker is recognised first). (The form of `push.ticket.key`.) The key is canonical base64url;
  `=` padding after it is ignored, and so are spaces, tabs, carriage returns and line feeds around
  the secret's text and around an entry, because that is what secret stores and operators add.
  **A secret that is neither a key ring nor the marker** (a wrong length, a `kid` twice, seventeen
  keys, anything else) makes every operation *unavailable* and is logged at ERROR without its
  content: it is never read as "no key" and never overwritten, except by destroying the key.
- For each field a **field key** is derived from a ring key with HKDF-SHA-256, with no salt and the
  info `fw-protect/v1/seal/<field label>`; and an **index key** with the info
  `fw-protect/v1/index/<field label>`.
- **Seal:** AES-256-GCM with a random 96-bit nonce under the field key of the current ring key.
  Associated data: `fw-protect/v1`, the client id and the field label, each followed by a zero byte.
  **The client id is bound exactly as the caller's `Context` gives it.** Where a client has two
  names (on the platform, its id `clt_...` and its identifier), they are two different bindings: an
  application uses one form of the client id for everything that touches protected data, or a value
  sealed under one name is *malformed* under the other.
- **The sealed text:** `fwp1.<kid>.<base64url, no padding, of nonce, ciphertext and tag>`, the
  nonce first. It is stored in a text column. It is longer than the plaintext by 28 bytes before
  encoding. The encoding is canonical: a text with padding, with a character outside the base64url
  alphabet (a line break included), with unused bits set in its last character or with fewer than
  28 bytes of data is not a sealed text.
- **Open** first reads the text: one that is not `fwp1.<kid>.<data>` as above is *malformed*,
  whatever the client's secret holds. Then it reads the `kid`, takes that key from the ring and
  verifies. A sealed text whose `kid` is not in the ring, and any sealed text when the client has
  no key at all, opens as **erased** (section 8), which is an expected outcome and not an error. A
  text that does not verify under its key is *malformed*.
- **What that means for a text moved to another client's row:** it never opens. It is *malformed*
  when that client's ring has a key with the same `kid`, and *erased* when it has not, which is the
  usual case with the random `kid` of a key the framework created (section 7). "Erased" is
  therefore not proof that nobody tampered with a row.

**Against a quantum computer.** The stored form uses symmetric algorithms only: no RSA, no elliptic
curve, nothing a quantum computer is known to break. The best known quantum attack on a symmetric
key (Grover's search) halves its strength in bits, which is why the keys here are 256 bits: AES-256
is the level the post-quantum standards themselves take as their strongest yardstick, and
HMAC-SHA-256 and HKDF-SHA-256 with 256-bit keys stand the same way. The part that is exposed is
outside this contract's format: the key **in transit** from AWS to the platform and from the
platform to the application travels over TLS, whose key exchange is public-key cryptography. A
recorded connection could be opened by a later quantum computer unless that connection used a
hybrid post-quantum key exchange; section 15 asks the platform to make sure it does.

The exact bytes are fixed by vectors in `conformance/protect/` (a key ring, a client, a field, a
nonce, a plaintext, the sealed text; and the index values), so that a Go replica opens what a Java
replica sealed.

## 5. The value type

A protected plaintext lives in the program as a value type of its own:

- Formatting it, logging it (as a value or inside a structure) and printing it for debugging give
  a fixed redaction mark. Serialising it to JSON fails, as the framework's `Secret` does: a
  protected value is not sent out by accident.
- The plaintext is taken out with one named call (`reveal`), which is what a reviewer searches for.
  A response type holds a plain string that the handler filled with that call, after the
  permission check.
- Equality compares in constant time.
- It never goes on a span, into an error's text, into an event or an audit row (section 9).

## 6. Equality search

For "find the row with this value" the application stores, beside the sealed text, an **index
value**: HMAC-SHA-256 of the normalised plaintext under the field's index key, written as
`<kid>.<base64url, no padding, of the 32 bytes>` in an indexed column of its own. The value stored
is the one under the **current** key. Computing it for a write is a write: it creates the client's
key when there is none, and fails as a seal does (section 7).

- **Normalising** is the application's, per field, and is part of the field's declaration (trim,
  lower-case an e-mail address, strip spaces from an account number). Change it and existing index
  values no longer match; it is as fixed as the label.
- A search computes the index value under **every key in the ring** (the current key's first) and
  matches any of them, so that a search keeps working while a rotation is under way. A search for a
  client without a key, or whose key was destroyed, has no values to match and finds nothing; it
  never creates a key.
- **What it reveals.** Within one client, two rows with the same value have the same index value,
  and anyone who can read the column can count how often a value occurs. That is acceptable for
  values that are close to unique (an identity number, an e-mail address) and not for values with
  few possibilities (a gender, a blood group, a yes or no): do not index those.
- No ordering, no prefix or partial match, and no search across clients.

## 7. Keys: provision, rotation

- **Provision, on first use** (owner ruling 3). A client needs a key before its first protected
  write, and the first protected write makes it: when the secret store answers that the client has
  no key, the framework generates 32 random bytes and stores the ring, then seals. The same call
  can be made ahead of time from tenant onboarding (plan item N5); nobody has to remember to.
  - **Only a write creates a key.** An open never does: a value that cannot be opened is *erased*.
  - **A key is never overwritten.** Overwriting a ring would turn everything sealed under it into
    erased data, so creation must be "write only when absent". The platform is asked for exactly
    that (ruling 4, section 15): two replicas, or two applications, creating at once end with one
    key and the loser reads the winner's. Until the platform has it, the framework takes a
    fleet-wide lock for that client ([locks](locks.md)), reveals again inside it and writes only
    when there is still none. The lock is the client-scoped key `fw-protect:<the secret's
    reference>`, held for a lease of 30 seconds (renewed while the work runs) and waited for up to
    10 seconds. A lock that was not had in time, a lock that was lost while the work ran and a lock
    store that failed are all *unavailable*: the caller tries again and finds the key the other
    replica made. **A secret store that can be written to therefore needs a lock**: building the
    module without one is a start-up problem.
  - **The store has the last word.** After writing the ring the framework drops its cached value,
    reads the secret back and works with what the store holds: its own ring, or another writer's.
    A store that does not then hold a ring is *unavailable*, and nothing is sealed.
  - **A created key has a random `kid`** (12 hexadecimal digits), so that a key made after an
    erasure never shares the `kid` of the destroyed one: what was sealed under the old key reads as
    erased, not as malformed.
  - **"No key" must be certain.** A key is created only on the store's definite answer that the
    secret does not exist. A store that could not be read, a reference that did not resolve, a
    store that refuses the secret (the platform's property is not a secret, a client the store
    cannot name) and any other failure are *unavailable*, and nothing is created. The same holds
    for a read: only the definite "no such secret" reads as erased.
  - **An erased client gets no new key.** Destroying a key leaves a marker in its place (section
    8), and a write for a client with the marker fails as `ERASED`. Without it, the first write
    after an offboarding would quietly start the client again under a fresh key.
  - An operator who wants the key in AWS creates the secret there and sets the reference on the
    platform before the client's first write; the framework then finds a key and creates nothing.
    A store that cannot be written to (`env`, `file`) is provisioned by hand.
- **A write that cannot get a key** fails with a typed outcome (`NO_KEY`, `ERASED` or
  *unavailable*). It is never stored in plaintext.
- **Rotation.** A new key is put first in the ring and the old ones stay. New values are sealed
  under the new key; old values still open. The application may re-seal rows at its own pace (a
  sweep that opens and seals each row whose `kid` is not the current one; the framework says
  whether a sealed text needs it) and recompute index values.
- **Retiring a key** removes it from the ring, and everything still sealed under it then reads as
  erased. Rows can be re-sealed first; **events cannot** (section 9): they are immutable, so an old
  key stays in the ring for as long as events sealed under it must stay readable, which in practice
  is the events' retention. A ring holds at most 16 keys.
- **Caching.** Keys are cached in the process by the secret store's cache policy (default five
  minutes, never caching "not found"; platform-config section 3). A replica therefore notices a
  new ring within that time. The framework keeps no second copy: every seal and open reads the ring
  through the secret store and derives the field's key again. While the store is failing, the
  cache's stale-on-error window (default five more minutes) keeps a replica working with the ring
  it last read, so the longest a replica can lag behind a change is the two together.

## 8. Erasure

Destroying a client's key makes every protected value of that client unreadable, in the live
database, in every replica and in every backup, without touching a row.

- **The call:** replace the client's secret through the secret store with the marker
  `erased:<instant>`, then drop the key from this process's cache. The key is gone; the marker is
  not a secret. Other replicas stop opening values within the cache time of section 7.
  - The instant is written `YYYY-MM-DDTHH:MM:SSZ`: UTC, to the second, from the injected clock. A
    secret that starts with `erased:` is the marker whatever follows; one whose instant is not in
    that form (an operator wrote it by hand) still means erased, and destroying the key again gives
    it an instant.
  - The call takes the lock of section 7, so that it cannot cross a replica that is creating the
    client's key, and decides on what the store holds, not on what the process has cached.
  - **It can be repeated.** Destroying a key that is already destroyed changes nothing and answers
    with the first instant. A client that never had a key gets the marker too, so that a later
    write does not start it; so does a secret that is not a key ring.
  - On the platform the marker is stored as a secret property like the ring it replaces, so that
    the reveal call still reads it.
  - A store that cannot be written to (`env`, `file`) cannot be marked: the call fails as
    *read-only* and an operator removes the key by hand.
- **Writing afterwards** fails as `ERASED` (section 7). Taking a client back is a deliberate act:
  an operator removes the marker, and the next write creates a new key. What was sealed under the
  destroyed key stays erased.
- **Reading afterwards:** every open gives **erased**. The application shows that as such; it is
  not an error and not a `500`.
- **When it is complete.** Erasure is only as final as the last copy of the key:
  - *A value the platform stored:* gone from the platform at once, and from the platform's database
    backups when those age out: **30 days** (owner ruling 5; the platform's backup retention must
    not be set longer without changing this figure).
  - *An AWS reference:* the marker replaces the reference, not the AWS secret. An operator deletes
    that in AWS; Secrets Manager keeps a deleted secret recoverable for 7 to 30 days unless deletion
    is forced.
  The application's erasure record therefore carries two instants: when the key was destroyed here,
  and the date after which no copy can exist, which is 30 days later in both cases.
- **What erasure does not cover:** fields that were not protected, index values (they are hashes
  under a key that is gone, and are deleted with the rows), copies the application sent elsewhere
  in plaintext (section 9), and the platform's own records about the client.
- Rows are purged afterwards by the application's offboarding (plan item N5). *Amended 2026-12-03
  (owner ruling, [client lifecycle](tenant-lifecycle.md) decision 17):* the order is export, then
  the stated wait, then destroy the key **as the first step of the purge**, then purge the rows. The
  key is not destroyed straight after the export, so that an offboarding cancelled during the wait
  has lost nothing. The export step runs **before** the key is destroyed and is the application's
  own code.

## 9. Events, audit rows, logs and other copies

A protected field that leaves the database in plaintext is outside erasure. So:

- An event and an audit row never carry the plaintext of a protected field.
- **They may carry the sealed text** (owner ruling 6). An event then holds the value as it was when
  the event happened, the platform's event store and every subscriber's copy hold only ciphertext,
  and destroying the client's key erases those copies too, which an event with plaintext could
  never offer.
- **Who can open it.** Only the application that sealed it: the key is that application's secret,
  and the platform reveals it to that application's service account alone. A subscriber inside the
  same application opens the value directly. An actor in another application who is permitted to
  see the value asks the owning application for it, through an operation of that application's API
  under a permission of its own, by the record's id. Handing another application the key, or an
  endpoint that opens any sealed text it is given, is not offered: the permission check must be the
  owner's, on a record it knows.
- An event's sealed text cannot be re-sealed, so it stays readable only while its key is in the
  ring (section 7).
- Logs, spans, metrics labels and error texts never carry it; the value type enforces this for
  formatting and logging, and review enforces it for `reveal`.
- Push messages, mail bodies, exports and search indexes are copies: each is the application's to
  account for in its erasure.

## 10. Configuration and code

No configuration of its own. Code: the protected fields with their normalising, and the secret
reference that holds the key ring (a `SecretRef`, by default the name `data-key` in the default
secret store). The secret store, its cache and its driver are the secrets module's.

Start-up problems, reported together: two fields with one label, a malformed label, no secrets
module (none given, or one without the store the key's reference names), and a secret store that
can be written to without a lock (section 7).

Outcomes of seal and open, all typed: sealed or opened; `NO_KEY` (seal only, and only with a store
that cannot be written to); `ERASED` (seal, for a client whose key was destroyed); **erased** (open); *unavailable* (the store could not be read: the caller answers `503` or retries; never a
fallback); *malformed* (a stored text that is not a sealed text of this field and client: a bug or
tampering, logged at ERROR without the text). Destroying a key has one more: *read-only* (section
8). A field that was not declared, a value that is not UTF-8 and a call without a client are
programming errors, refused before the secret store is asked.

## 11. Tracing, logs and metrics

- Reading a key from the store is the secret store's call and is traced and cached as it is today.
  Seal and open make no span.
- Metrics: `fw_protect_operations_total{op,outcome}` (`seal`, `open`, `index`; `ok`, `erased`,
  `no_key`, `unavailable`, `malformed`). No label carries a field's value or a client. `index`
  counts both the value computed for a write and the values computed for a search; a search for a
  client without a key counts as `erased`. A programming error (section 10) is not counted.
- Provisioning and key destruction are logged at INFO with the client and the `kid`, never key
  material, and each is an audit row of the use case that did it. A rotation step is an operator's
  change to the secret, made in the secret store and audited there (the platform audits every
  set); the framework has no moment at which to log it. A secret that is not a key ring and a
  malformed text are logged at ERROR with the client (and the field), never the content.

## 12. Not in scope

- A key service or a cloud KMS driver. The key source is an interface, so one can be added; none is
  planned (ruling 1).
- A data key per record or per row wrapped by the client's key. One derived key per field is
  enough at the volumes a field holds, and rotation is the remedy for more.
- Encrypting whole tables, databases or disks: that is infrastructure, and it does not give erasure
  per client.
- Search beyond equality: ranges, sorting, partial matches, search across clients.
- Tokenisation, format-preserving encryption, masking for display (an application formats what it
  reveals).
- Protecting object-store content and files (owner ruling 7). A file's bytes are not a field.
- Key escrow and recovery of an erased client.

## 13. Rulings and decisions

Owner rulings (2026-12-03):

1. **Key custody is the per-client secret that exists:** an AWS Parameter Store or Secrets Manager
   reference, falling back to a value the platform stores encrypted. No key service.
2. **The platform announces a client's offboarding with a date** by which every application must
   have destroyed that client's keys (plan item N5 carries it).
3. **A key is created on first use**, by the first protected write, as well as from onboarding
   (section 7).
4. **The platform offers "create only if absent" for a secret**, and key creation uses it
   (sections 7 and 15).
5. **Thirty days** is the platform's backup retention for the purpose of erasure (section 8).
6. **Sealed text may travel in events** and is opened only by the application that sealed it;
   another application's actor reads the value through the owner's API (section 9).
7. **Files in object stores are left out.**

Confirmed by the owner 2026-12-03 (the go-ahead to build on them):

8. One key ring per client holding the keys directly; a key derived per field; no data key per
   record (sections 4 and 12).
9. AES-256-GCM, HKDF-SHA-256 and HMAC-SHA-256, with the text form `fwp1.<kid>.<data>` (section 4).
10. A missing key reads as *erased*, an expected outcome; a write that cannot get a key fails;
    nothing falls back to plaintext (sections 4, 7 and 8).
11. Equality search by a keyed hash per client and field, with the warning about values of few
    possibilities (section 6).
12. Events and audit rows never carry a protected plaintext (section 9).
13. Erasure is stated with two instants (section 8).
14. Destroying a key leaves a marker, so that a later write does not start an erased client again
    under a new key; an operator removes the marker to take the client back (sections 7 and 8).
15. A key stays in the ring while events sealed under it must stay readable; a ring holds at most
    16 keys (sections 7 and 9).

Added by the Go build (2026-12-03) and accepted by the owner the same day. On decision 18 the
owner was asked the alternatives (refuse the identifier form; hold real data until the platform has
"create only if absent") and ruled: one form of the client id, by rule, for now.

16. A protected value is UTF-8 text, a label has at most 100 characters, and the encodings are
    canonical (sections 3 and 4).
17. The key ring's exact grammar; a secret that is neither a ring nor the marker is *unavailable*
    and is never overwritten (section 4).
18. The client id is bound as the `Context` gives it, so an application uses one form of it
    (section 4).
19. A text is read before the key is; a text moved to another client reads as *erased* when that
    client has no key of its `kid` (section 4).
20. The lock's key, lease and wait; a writable store needs a lock at start-up; the store is read
    back after a key is written; a created key has a random `kid` (section 7).
21. A store's refusal is *unavailable*, for a write and for a read (section 7).
22. The marker's instant is `YYYY-MM-DDTHH:MM:SSZ`; destroying takes the lock, can be repeated,
    marks a client that never had a key, and is *read-only* on `env` and `file` (section 8).
23. The framework logs no rotation step (section 11).
24. A secret store may be written to through an optional capability of its driver, used for the
    key and the marker and for nothing else (section 16).

## 14. Open questions

1. Should an application be able to read the age of a client's keys, to prompt a rotation, or is
   rotation only ever an operator's decision?
2. Is 30 days also the longest an AWS secret may stay recoverable after deletion, so that one date
   holds for both kinds of custody?

## 15. What the platform must provide

Nothing blocks a first build: per-client secrets, their confinement to the application and its
clients, the reveal call and external references exist. Wanted:

1. **Create only if absent** on the set call for a secret (ruling 4): a write that fails when the
   property exists, value or reference. The framework's lock is the stand-in until then and
   protects only against replicas of the same application.
2. **The offboarding announcement** with its date (ruling 2), specified with plan item N5.
3. **Backup retention of at most 30 days** for the tables that hold secret values (ruling 5), or
   this contract's figure changes.
4. **A hybrid post-quantum key exchange on the connections a key travels over**: the platform's
   own endpoint, and its calls to AWS Secrets Manager and Parameter Store (section 4). Go's TLS
   offers one by default; whether each hop negotiates it is to be checked, not assumed.

## 16. Go (built 2026-12-03)

Package `go/protect`. Standard library only (`crypto/aes`, `crypto/cipher`, `crypto/hkdf`,
`crypto/hmac`, `crypto/sha256`, `crypto/rand`, `crypto/subtle`); no table, no setting.

| What | API |
|---|---|
| A field | `NewField(label, opts...) Field`, declared as a package-level value; `Normalise(func(string) string)` |
| The value type | `NewValue(plaintext) Value`; `Reveal()`, `Equal(other)`; `String`, `GoString`, `Format` and `LogValue` give `Protected[****]`; `MarshalJSON` and `MarshalText` fail |
| The module | `Declare(app, fields...) *Declared`; `Build(ctx, b, declared, resolver, opts...) (*Protector, error)` with `KeyRef(ref)` (default the name `data-key` in the default secret store) and `WithLock(lock)` |
| Seal and open | `Seal(ctx, cx, field, value) (string, error)`; `Open(ctx, cx, field, sealed) (Opening, error)`, where `Opening` is `Opened{Value}` or `Erased{}` |
| Equality search | `Index(ctx, cx, field, value) (string, error)` (to store); `SearchValues(ctx, cx, field, value) ([]string, error)` (to match, one per ring key) |
| Rotation | `NeedsReseal(ctx, cx, sealed) (bool, error)`: true for a text under a key that is in the ring and is not the current one |
| Keys | `Provision(ctx, cx) (Provisioned{KeyID, Created}, error)`; `Destroy(ctx, cx) (Destroyed{At, CompleteAfter, Already}, error)`; `ErasureWait` is the 30 days |

The outcomes that are failures are errors to test with `errors.Is`: `ErrNoKey` (`NO_KEY`),
`ErrErased` (`ERASED`), `ErrUnavailable`, `ErrMalformed`, `ErrReadOnly`, and for the programming
errors `ErrUnknownField` and `ErrNotText`. *Erased* on open is the value `Erased{}`, not an error.
The client of every call is `cx.Client()`.

**Writing a key.** `secrets.Store` could only read. A driver that can also write implements the
optional interface `secrets.Writer` (`Put(ctx, client, name, value) error`); an application reaches
it through `Resolver.Writable(ref)` and `Resolver.Put(ctx, client, ref, value)`, which looks through
the cache, refuses an empty value, answers `secrets.ErrReadOnly` for a driver without the interface
and drops the cached value afterwards. It is implemented by the platform driver
(`flowcatalyst.PlatformSecrets`, over the new `PlatformClient.SetConfigSecret`: the platform's set
call with `valueType` `SECRET`, as the application's service account) and by
`secrets.NewMemoryStore()` with `secrets.Memory(store)`, a store for tests and local development
that start-up refuses unless `APP_ENV` is `local` or `test`. `env` and `file` stay read-only.

**A fixed nonce** is a hook of the package's own tests (`export_test.go`); nothing an application can
call seals with a chosen nonce.

**Vectors:** `conformance/protect/` (`seal.json`, `index.json`, `keyrings.json`), written by a
stand-alone program on the standard library, not by the package, and run by
`go/protect/vectors_test.go` through the built module.

Not built: the platform's "create only if absent" (the lock stands in); reading the age of a key
(open question 1); anything of section 12.

## 17. Java (built 2026-12-04)

Module `framework-protect` (`io.flowcatalyst.framework.protect`), a port of section 16. The JDK's
own cryptography only (`javax.crypto.KDF` `HKDF-SHA256`, `Cipher` `AES/GCM/NoPadding`, `Mac`
`HmacSHA256`, `SecureRandom`, `MessageDigest.isEqual`); no table, no setting. It passes the vectors
of `conformance/protect` (`ProtectVectorsTest`): a Java replica opens what a Go replica sealed, and
the reverse.

| What | API |
|---|---|
| A field | `ProtectedField.of(label)`, `ProtectedField.of(label, UnaryOperator<String> normalise)`, declared as a `static final` constant; `label()` |
| The value type | `ProtectedValue.of(plaintext)`; `reveal()`; `equals` by content in constant time, `hashCode` constant; `toString()` gives `Protected[****]`; not `Serializable`; a Jackson mapper fails to write it and to read it (a `DatabindException` whose message holds no value) |
| The module | `ProtectModule.builder().field(f)` / `.fields(f...)`, `.keyRef(SecretRef)` (default `data-key`, `ProtectModule.DEFAULT_KEY_NAME`), `.locks()` (the default lock store) or `.locks(store)`, `.build()`; it provides `Protector` |
| Seal and open | `String seal(Context, ProtectedField, ProtectedValue)`; `Opening open(Context, ProtectedField, String)`, `Opening` sealed: `Opening.Opened(value)` or `Opening.Erased()` |
| Equality search | `String index(Context, field, value)`; `List<String> searchValues(Context, field, value)` |
| Rotation | `boolean needsReseal(Context, String sealed)` |
| Keys | `Provisioned provision(Context)` (`keyId`, `created`); `Destroyed destroy(Context)` (`at`, `completeAfter`, `already`); `Protector.ERASURE_WAIT` is the 30 days |

Where Java differs from section 16:

1. **Failures are one unchecked exception**, `ProtectException`, with `kind()` one of `NO_KEY`,
   `ERASED`, `UNAVAILABLE`, `MALFORMED`, `READ_ONLY`; its message starts with Go's error text
   (`protect: ...`). The programming errors are `IllegalArgumentException`: a field not given to
   the builder (Go `ErrUnknownField`) and a value that cannot be encoded as UTF-8, which in Java is
   a `String` with an unpaired surrogate (Go `ErrNotText`). *Erased* on open is `Opening.Erased`,
   not an exception.
2. **No call without a client**: a Java `Context` always has one, so Go's refusal of a context
   without a client has no Java counterpart. A zero field or a zero reference cannot be made.
3. **The lock** is a lock store of the locks module, named on the builder (`.locks()` or
   `.locks(name)`), not a lock handed to `Build`. Start-up reports the same problems as Go's,
   together: a malformed label, two fields with one label, no `SecretResolver`, a reference whose
   store is unknown, a named lock store that does not exist, and a writable store without `.locks()`.
4. **The fixed nonce** and the lock's lease and wait are package-private hooks for the module's own
   tests (`Protector.random`, `Protector.lockTimes`).
5. **Log lines** carry their fields as `key=value` in the message text (`client=`, `kid=`,
   `field=`, `reason=`), as the Java framework's other lines do; the texts and levels are Go's.
6. **The value type** refuses JSON through a Jackson serializer and deserializer of its own, so
   `framework-protect` depends on `jackson-databind`: under Jackson 3's defaults a class without
   properties would be written as `{}`, and Jackson's own refusal to read one repeats the input.

**Writing a key** (secrets contract section 4, "Writing a secret"): `SecretWriter`
(`put(ClientId, name, Secret)`), the optional capability of a `SecretStore`; `SecretResolver.writable(ref)`
and `SecretResolver.put(client, ref, value)`, which looks through the cache, refuses an empty value
(`IllegalArgumentException`), throws `SecretReadOnlyException` for a store without the capability
and drops this process's cached value afterwards. Implemented by `PlatformSecrets.store()` (the
platform's set call with `valueType` `SECRET`, at the client's scope) and by `MemorySecretStore`
with `SecretStores.memory(store)`, refused at start-up unless `APP_ENV` is `local` or `test`.

Not built in Java either: what section 16 lists.
