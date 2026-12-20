# Contract: object stores

Status: built 2026-10-21 (Java). Drivers: `memory`, `folder`, `s3`. Requested by the ingest control
plane, which had built its own `SetArchive` (put, get, delete by key; a folder and an S3 driver on
AWS SDK 2.59.1) and will switch to this.

**Amended 2026-12-03 for plan item N7** (sections 10 to 20): signed URLs, streaming, listing and
multipart uploads. **Built in Go 2026-12-03** (section 19 says exactly what) **and in Java
2026-12-04** (section 22); Rust not yet, and sections 1 to 9 remain all that it implements. Built in
TypeScript 2026-12-17, sections 1 to 22 (`@seroni/objectstore`: the `memory`, `folder` and `s3` drivers, `readUrl`,
`writeUrl`, `openStream`, `writeStream`, `listObjects`, `startUpload`, `partUrl`, `completeUpload`, `abortUpload`,
and `objectStoreRoutes` for the signed routes). The points the amendment decides beyond the plan
row are listed in section 20 for the owner to confirm.

An object store keeps named byte values. It follows the lock-store pattern (config-and-code
contract, section 3.4): stores are named in code, each with a driver chosen by its factory; there is
no configuration.

## 1. Operations

| Operation | Result |
|---|---|
| `put(key, content)` | Stores the value, replacing any earlier value completely and atomically for readers (old value or new, never a mixture). Empty content is a value |
| `get(key)` | `Optional<byte[]>`: empty when there is no value |
| `delete(key)` | Removes the value; removing an absent value is not an error |
| put with a content type | Stores the value with its content type (amended 2026-11-07) |
| get with the content type | The value and its content type as stored (amended 2026-11-07) |

*Amended 2026-11-07 (fulfil-go fixes, items B3 and the integration rulings; owner-approved):* the
content type is the one piece of metadata. Both frameworks apply the same rule: an empty one (Java
`null` or `""`, Go `""`) stores `application/octet-stream`; anything else must be at most 255
printable ASCII characters (spaces allowed, no line breaks) and a media type as Go's
`mime.ParseMediaType` reads one (a type, optionally `/subtype`, then `; name=value` parameters whose
value is a token or a quoted string, no parameter twice with different values), else it is refused
like a bad key (Java `IllegalArgumentException`, Go `ErrInvalidArgument`) and nothing is stored. It is
stored as given. A value stored without one reads back as `application/octet-stream`; a put replaces
the type with the bytes; delete removes both. The s3 driver keeps it as the object's `Content-Type`
(Java reads S3's own `binary/octet-stream` as `application/octet-stream`); the folder driver in a
hidden file `.<name>.content-type` beside the value (Go writes it after the value, Java before it, so
a reader racing a type change may briefly see the new bytes with the old type, or the old bytes with
the new type; a type file that holds no media type is a store failure, not a guess); the memory driver beside the bytes. Java: `put(key, bytes,
contentType)` and `read(key)` → `StoredObject(content, contentType)`, `StoredObject.DEFAULT_CONTENT_TYPE`,
`StoredObject.checkContentType`; Go: `PutObject(ctx, key, Object{Content, ContentType})`,
`GetObject(ctx, key) (Object, bool, error)`, `DefaultContentType`, `CheckContentType`. The Java tests
hold Go's verdicts on about fifty edge cases (`MediaTypeTable`).

Nothing else among the whole-value operations: no other metadata, conditional writes or partial
reads, so every driver can honour the contract the same way. Returned and stored arrays are copies.
Signed URLs, streaming, listing and multipart uploads are sections 10 to 16 (amended 2026-12-03).

## 2. Keys

1 to 512 characters; segments separated by a single `/`; each segment `[A-Za-z0-9][A-Za-z0-9._-]*`.
So no leading or trailing slash, no empty segment, no segment starting with `.` (no `.` or `..`),
no space, backslash, control character or non-ASCII. A refused key is `IllegalArgumentException`
from `put`, `get` and `delete` on every driver. A key must not be both a value and the start of
another key; the folder driver reports it as `ObjectStoreException`.

The rules are also a shared vector, `conformance/objectstore/keys.json`: 47 candidate keys and whether each is
accepted (a long key is written as `repeat` and `length`: the text repeated and cut to that length). Java writes it;
Go and Rust compare their own checks against it.

## 3. Limits and errors

`maxBytes` per store, default 64 MiB (`withMaxBytes`). Over the limit: `put` throws
`IllegalArgumentException` and stores nothing; `get` of a value that is over the limit
(changed behind the store's back) throws `ObjectStoreException`. Any I/O or service failure is
`ObjectStoreException` naming the store and key. The framework does not retry.

## 4. Drivers

**memory.** A concurrent map in the JVM. For tests.

**folder.** A file per value under an absolute directory (created if missing; resolved to its real
path). Allowed only when `APP_ENV` (default `local`) is `local` or `test`; otherwise the store
fails to build and start-up fails naming it. A `put` writes a hidden temporary file beside the target
and moves it into place (atomic move where the file system has one). Keys cannot start a segment with
a dot, so temporary files never collide with keys and a key cannot leave the directory; a path
reached through a symbolic link that leads outside the directory is refused.

**s3** (`framework-objectstore-s3`, AWS SDK for Java 2.59.1, the synchronous client without
the Netty client). Credentials from the SDK's default provider chain; region from `withRegion` or the
chain. `withPrefix` places all keys under a prefix (itself a valid key). `withEndpoint` selects an
S3-compatible service: path-style addressing, and request and response checksums only when required
(not every compatible service accepts the trailer). At start-up the bucket is checked with
`HeadBucket` unless `withVerifyAtStartup(false)`; a failure fails start-up naming the store and
bucket. The SDK client is closed with the application.

## 5. Lifecycle

`ObjectStores` (the registry: `get(name)`, `defaultInstance()`, `names()`) is closed when the
application stops and closes every store that is `AutoCloseable`. If any store fails to build,
stores built before it are closed and start-up fails with the problems.

## 6. Tests

`ObjectStoreContract` is published in the `framework-objectstore` test-jar and extended by every
driver's test. The S3 driver is tested against an in-process S3 (the real SDK over HTTP) and, when
`FW_S3_ENDPOINT` is set, against a real S3-compatible service (verified against LocalStack on
2026-10-21).

*Amended 2026-11-07:* `ObjectStoreContract` also covers content types (section 1).

*Amended 2026-12-03 (Go):* the suite (`objectstoretest.Run`) also covers sections 12 to 16 for every
driver, sixteen cases and the clean-up case, sending real HTTP requests to the signed URLs: for
`memory` and `folder` to the application's signed routes on a real HTTP server, for `s3` to an
in-process S3 that verifies each presigned request's Signature Version 4 with the SDK's own signer.
The whole suite also ran against LocalStack 3.8.1 with its signature validation turned on
(`S3_SKIP_SIGNATURE_VALIDATION=0`) on 2026-12-03, which confirmed that a write URL refuses another
length or content type. It has not run against AWS itself.

## 7. Not in this contract

Metadata other than the content type, conditional puts and encryption settings. (Streaming reads
and writes, listing, multipart uploads and signed URLs were here until the amendment of 2026-12-03;
what that amendment leaves out is section 18.)

## 8. Go

The Go framework implements this contract (guide: the site page `/framework/core/object-stores/`, status G8; the 2026-12-03 amendment is section 19): package
`objectstore` with the `memory` and `folder` drivers, `objectstore/s3store` on the AWS SDK for Go v2, and
`objectstore/objectstoretest`, the contract suite. It is the second runtime; the key rules are checked
against the shared vector `conformance/objectstore/keys.json`. Go-shaped differences: `get` returns
`(value, found, error)`, a refused key or an oversized value is an error wrapping
`ErrInvalidArgument`, and any I/O or service failure wraps `ErrStore`. The S3 test also ran against
LocalStack on 2026-10-21.

## 9. Rust

The Rust framework implements this contract (guide: `guide/rust/object-stores.md`, status RA-13): crate
`fw-objectstore` with the `memory` and `folder` drivers and the `s3` driver behind the Cargo feature
`s3` (AWS SDK for Rust), and `fw_objectstore::testing`, the contract suite. The key rules are checked
against the shared vector `conformance/objectstore/keys.json`. Rust-shaped differences: `get` returns
`Option<Vec<u8>>`, a refused key or an oversized value is `ObjectStoreError::Argument`, any I/O or service
failure is `ObjectStoreError::Failed`, stores are built with `ObjectStores::builder()...build(boot)`
(no module), and the S3 client has nothing to close. The S3 test also ran against LocalStack on
2026-10-21.

## 10. Amendment 2026-12-03 (plan item N7): what is added, and the rule

Sections 1 to 9 keep a value as one byte array. That stops being enough when the value is a
50 MiB video a phone uploads (the application should not carry the bytes), a 2 GiB export a job
writes (it does not fit in memory), or a document a mail links to (outbound mail has no attachments;
mail contract, ruling 6). This amendment adds four capabilities, in the order they are built:

| Capability | Section | For |
|---|---|---|
| **Signed URLs** | 12, 13 | A browser, a phone or a mail reader reads or writes one value directly, without the application's credentials and without the bytes passing through the application |
| **Streaming** | 14 | The application reads or writes a value larger than it wants in memory |
| **Listing** | 15 | The keys under a prefix, in order, a page at a time |
| **Multipart uploads** | 16 | A client uploads a large value in parts, each to a signed URL, and can retry one part |

Platform: nothing (owner rule: the platform takes only what is genuinely shared or needs central
control; a bucket is the application's).

**The whole-value operations and the driver contract of sections 1 to 5 do not change.** Each
capability is a separate, optional part of the driver contract. All three framework drivers
implement all four. A driver that lacks one (a driver written outside the framework, or the memory
and folder drivers asked for a URL before the signed routes are configured) answers with the
**unsupported** outcome, a typed failure the caller can test for, which names the store and what is
missing. It never panics and never pretends.

## 11. Limits

- **Two size limits per store.** `maxBytes` (section 3, default 64 MiB) stays the limit of a whole
  value, because a whole value is held in memory. **`maxStreamBytes`** is the largest value a
  streamed write, a write URL or a multipart upload may store: default 5 GiB on `folder` and `s3`,
  and the store's `maxBytes` on `memory` (which holds everything in memory). A streamed read has
  no limit: the caller decides how much it reads.
- **Expiry of a signed URL:** 1 second to 7 days, default 15 minutes, the same on every driver.
  Outside the range is refused like a bad key. (Seven days is the most S3's signature allows.)
- **A part** of a multipart upload: numbered 1 to 10,000; every part except the last is at least
  5 MiB (S3's rule, enforced by every driver so that a test on `memory` refuses what S3 would).

## 12. Signed URLs

Two operations, on a key that section 2 accepts:

| Operation | Takes | Result |
|---|---|---|
| read URL | expiry; optionally a **download name** | A URL that answers `GET` with the value and its content type until it expires. (S3 signs the method, so its URL does not answer `HEAD`; the application routes do, section 13.4) |
| write URL | expiry; the **content type**; the **exact size** in bytes | A URL that accepts one `PUT` shape until it expires: that key, that content type, exactly that many bytes |

The result carries the method, the URL, the headers the client must send (`Content-Type` for a
write) and the moment it expires. Signing a read URL does not check that the value exists: the URL
answers `404` if it does not.

Rules, the same on every driver:

1. **A URL is for one key and one method.** Nothing in it can be changed to reach another key,
   another store or another method.
2. **A write URL states the exact size, 1 byte or more, and at most `maxStreamBytes`.** The
   application learns the size from the client (a browser knows `file.size`), decides whether it
   allows it, and signs it. An exact size is a tighter bound than a maximum and is the one bound S3
   enforces on a `PUT` (section 12.1). A size of 0 is refused: an empty value is written by the
   application with `put`.
3. **The content type** follows section 1's rule and is stored exactly as signed; the client must
   send it exactly. An empty one signs `application/octet-stream`.
4. **The download name**, when given, makes the answer `Content-Disposition: attachment;
   filename="<name>"`. It is one key segment by section 2's rule (letters, digits, `.`, `-`, `_`,
   starting with a letter or digit), at most 255 characters, so it needs no escaping anywhere.
5. A write URL can be used more than once until it expires, each time replacing the value with
   another of the same size and type. An application that must take one upload only gives each
   upload a key of its own and records the first completion.
6. The upload replaces any earlier value completely and atomically for readers, as `put` does.

### 12.1 What S3 enforces, and what it does not

The s3 driver signs with the SDK's presigner over the store's own client: the same credentials,
region, endpoint and addressing as every other call, Signature Version 4 in the query string. No
second AWS library.

- **Read:** `GetObject`, with `response-content-disposition` for the download name.
- **Write:** `PutObject` with `content-type` and `content-length` among the signed headers. S3
  answers `403 SignatureDoesNotMatch` to a request whose type or length differs, so both bounds
  are enforced by S3 itself. (Read from the SDK, v1.114: it signs `content-length` only when the
  length is above zero, which is the other reason for rule 2.)
- **S3 cannot bound a `PUT` by a size range.** A POST policy can (`content-length-range`), but it is
  a form upload with different client code; it is not offered (section 18).
- **Expiry and credentials.** A URL signed with temporary credentials (a role, which is the usual
  deployment) stops working when those credentials expire, typically after 1 to 12 hours, whatever
  expiry was asked for. The framework cannot see that lifetime. A link that must work for days (in
  a mail) should point at a route of the application that authorises the reader and redirects to a
  URL signed at that moment.
- **What the URL shows.** The bucket, the key with the store's prefix, and the access key id are
  readable in the URL. Keys must not contain anything secret.
- **Browsers.** A browser may call a signed S3 URL only when the bucket's CORS configuration allows
  the application's origin, the methods `GET` and `PUT`, the request header `Content-Type`, and
  exposes the response header `ETag` (needed for multipart). That is the operator's to set; the
  framework does not change bucket configuration.

## 13. Signed application routes (memory and folder)

The memory and folder drivers have no service that verifies a signature, so their URLs point at two
routes of the application, which verify and then read or write the store. The format is fixed here
so that any implementation of this contract can verify a URL another one signed (a Java and a Go
replica behind one load balancer, sharing a folder in local development). `folder` remains for
`APP_ENV` `local` and `test` only (section 4).

### 13.1 The URL

```
{public-base-url}{path}/{store}?v=1&key={key}&exp={exp}[&ct={type}&len={bytes}][&dl={name}][&upload={id}&part={n}]&kid={kid}&sig={sig}
```

| Parameter | On | Value |
|---|---|---|
| `v` | all | `1` |
| `key` | all | the key (section 2) |
| `exp` | all | when the URL expires: seconds since 1970-01-01T00:00:00Z, decimal |
| `ct` | a write of a whole value | the content type, as it will be stored |
| `len` | a write | the exact body length in bytes, decimal, at least 1 |
| `dl` | a read, optional | the download name |
| `upload`, `part` | a write of one part (section 16) | the upload's id and the part's number; `ct` is absent |
| `kid` | all | the id of the signing key |
| `sig` | all | the signature |

Values are percent-encoded as query values. The order of parameters does not matter. `{store}` is
the store's name (`[a-z][a-z0-9-]*`). The key is in the query, not the path: a key contains `/`,
the router has no wildcard segments, and an encoded `/` in a path does not survive every proxy.

### 13.2 The signature

`sig` is the base64url encoding, without padding, of HMAC-SHA256 over the **string to sign**, with
the secret of the key named by `kid`. The string to sign is these ten fields in this order, each
followed by one line feed (`0x0A`):

| # | Field | Value |
|---|---|---|
| 1 | format | `fw-object-url-v1` |
| 2 | method | `GET` or `PUT` |
| 3 | store | the store's name |
| 4 | key | the key |
| 5 | exp | as in the URL |
| 6 | content type | as in `ct`; empty for a read and for a part |
| 7 | length | as in `len`; empty for a read |
| 8 | download name | as in `dl`; empty when there is none |
| 9 | upload id | as in `upload`; empty unless a part |
| 10 | part number | as in `part`; empty unless a part |

No field can contain a line feed (keys, names, ids and numbers by their character rules, a content
type by section 1), so the string has one reading. Decimal numbers have no sign, no leading zero
and no spaces.

**Worked example** (held by the Go test `TestSignedURLFormat`). The key `k1` whose secret is the 32
bytes `0x00` to `0x1f` (`k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`, a test value, not a
secret of anything), the store `t`, a read of `clients/c1/invoices/2026-11.pdf` with the download
name `invoice.pdf`, signed at 2026-12-03T10:00:00Z for 15 minutes. The string to sign is
`fw-object-url-v1`, `GET`, `t`, `clients/c1/invoices/2026-11.pdf`, `1796292900`, an empty line, an
empty line, `invoice.pdf`, an empty line, an empty line (each followed by a line feed), and the URL
is

```
{public-base-url}/object-stores/t?v=1&key=clients%2Fc1%2Finvoices%2F2026-11.pdf&exp=1796292900&dl=invoice.pdf&kid=k1&sig=jLSUMPxG1JcVT3nCJeUr2hVzxi6H9_-QVRnMyugNSbg
```

### 13.3 Verification

A request is refused with `403 SIGNED_URL_INVALID` unless every step passes, in this order:

1. No parameter of section 13.1 appears twice. Parameters the contract does not name are ignored
   (they are not signed and nothing reads them; mail and analytics tools add some to links).
2. `v` is `1`.
3. The shape fits the method. `GET` (and `HEAD`, verified as `GET`): `ct`, `len`, `upload` and
   `part` absent. `PUT`: `len` present and `dl` absent; and either `ct` present with `upload` and
   `part` absent (a whole value), or `upload` and `part` present with `ct` absent (a part).
4. `kid` names a configured key.
5. The signature, recomputed from the request's method, the `{store}` of the path and the
   parameters, equals `sig`. The comparison is constant-time (on the decoded bytes).
6. `exp` is later than the verifying instance's clock, else `403 SIGNED_URL_EXPIRED`. Expiry is
   checked after the signature so that only a URL the application signed is told it has expired.
7. The store exists and is one whose URLs are application routes (a URL for an s3 store is never
   served here), and the key, content type, length and names pass their own rules again.

Then, for a `PUT`: the request must carry `Content-Length` equal to `len` (`411 LENGTH_REQUIRED`
without one, `400 VALIDATION` when it differs), and for a whole value `Content-Type` equal to `ct`
after trimming surrounding white space (`400 VALIDATION`). The body is read up to `len` bytes and
stored only if it is exactly that long.

### 13.4 The routes and their answers

`GET {path}/{store}` and `PUT {path}/{store}`. They take no session, no bearer token and no
`Context`: the signature is the only credential, and a cookie or `Authorization` header sent with the
request is not read. They are mounted explicitly by the application (in Go by a package beside the
core one, so that the core does not depend on the HTTP layer). An application that does not mount
them and signs a memory or folder URL gets a URL that answers `404`.

| Request | Answer |
|---|---|
| `GET`, the value exists | `200`, the bytes; `Content-Type` as stored; `Content-Length`; `Content-Disposition: attachment; filename="<dl>"` when signed with one; `X-Content-Type-Options: nosniff`; `Content-Security-Policy: sandbox; default-src 'none'`; `Cache-Control: private, no-store` |
| `GET`, no value | `404 NOT_FOUND` |
| `PUT` of a whole value, stored | `200`, no body |
| `PUT` of a part, stored | `200`, no body, `ETag: "<tag>"`, which the client reports at completion |
| `PUT` of a part whose upload is unknown | `404 NOT_FOUND` |
| over the route's body limit | `413 PAYLOAD_TOO_LARGE` (the route's limit is the largest `maxStreamBytes` among the stores it serves, not `http.max-body-bytes`) |

The three protective headers are there because the bytes were uploaded by someone and are served
from the application's own origin: a stored HTML page must not run as the application. `Range`
requests are not honoured (the whole value is answered).

### 13.5 The signing keys and the settings

Settings, component `object-stores` (the module declared none before this amendment):

| Key | Type | Default | Meaning |
|---|---|---|---|
| `object-stores.signed-urls.key` | secret | none | The keys that sign and verify application-route URLs: `<kid>:<base64url, no padding, of 32 to 64 random bytes>`, comma-separated, **the current key first, then the previous one**; at most two. `kid` is `[A-Za-z0-9._-]{1,64}`. URLs are signed with the first and verified with either, so a key is rotated by putting the new one first, deploying, and removing the old one after the longest expiry has passed |
| `object-stores.signed-urls.public-base-url` | string | `auth.public-base-url` when the auth module is declared | Where clients reach the application: an absolute `https` URL (or `http` when `APP_ENV` is `local` or `test`), without query or fragment. Without one, the memory and folder drivers answer **unsupported** to a URL request |
| `object-stores.signed-urls.path` | string | `/object-stores` | The routes' base path: literal segments, starting with `/`, not ending with one |
| `object-stores.uploads.max-age` | duration | `24h` | An unfinished multipart upload older than this is aborted (section 16.3). 1h to 168h |
| `object-stores.uploads.cleanup-interval` | duration | `1h` | How often the clean-up loop runs. 1m to 24h |

**Without `object-stores.signed-urls.key` each process makes a random key at start-up** (`kid`
`process`), and says so in one `INFO` line that does not contain it. That is right for `memory`
(the values die with the process too) and for `folder` on one developer's machine; processes that
serve one folder together must share a configured key. *Owner ruling 2026-12-03:* the random key
is for `APP_ENV` `local` and `test` only. In any other environment, start-up fails when a store
signs URLs of the application's routes (a public base URL is set) and no key is configured. The
`folder` driver was already refused there, so this reaches a `memory` store served by an
application that is not local. None of these settings matter to an
application whose stores are all `s3`.

## 14. Streaming

| Operation | Result |
|---|---|
| open(key) | The value as a stream to read, with its size in bytes and its content type; absent when there is no value. The caller closes it. No size limit |
| write(key, stream, content type, size) | Stores what the stream yields, replacing any earlier value completely and atomically for readers. **Size** is the exact number of bytes when it is known (a stream that yields more or fewer is refused and nothing is stored), or "not known" (the stream is read to its end). Over `maxStreamBytes`, known or found while reading, is refused like an oversized `put` and nothing is stored |

A value written whole can be opened and a value written by a stream can be read whole (up to
`maxBytes`). Driver notes:

- **memory** reads the stream into memory, then swaps the value in.
- **folder** writes the stream to the hidden temporary file and moves it into place (section 4).
- **s3** does not need the stream to be seekable or of known length, and takes no upload-manager
  library: it reads the stream in parts of 8 MiB held in memory (larger when `maxStreamBytes`
  needs more than 10,000 parts of that size). A stream that ends within the first part is one
  `PutObject`; a longer one is a multipart upload the driver starts, completes and, on any failure,
  aborts. So a streamed write costs up to one part of memory, not the value.

## 15. Listing

`list(prefix, after, limit)` answers a page: entries (the key and the size in bytes) **in ascending
order of the key's bytes**, only keys that start with `prefix` and are greater than `after`, at most
`limit` of them, and **next**: the last key of the page when more may follow, empty when the listing
is complete. The next page is the same call with `after` set to `next`.

- `prefix` is empty (every key), or a key (section 2) optionally followed by one `/`. It is a
  prefix of the text, not of the segments: `sets/2026` matches `sets/2026-10/a` and `sets/20260/b`.
  To list "the folder" `sets/2026`, end the prefix with `/`.
- `after` is empty or a key. The cursor is a key, not an opaque token, so a caller may start
  anywhere and a page costs the same however deep it is on s3.
- `limit` is 1 to 1,000; not given means 1,000.
- A listing is not a snapshot: a key written or deleted while paging may or may not appear.
- Only values appear: not the folder driver's hidden files, not unfinished uploads. In an s3
  bucket, an object under the store's prefix whose name is not a key by section 2 (written by
  something else) is skipped.
- No modified time, no content type: every driver can give the key and the size cheaply and
  identically; the rest is section 18.

Driver notes: **s3** is `ListObjectsV2` with `StartAfter`; **memory** and **folder** collect the
matching keys and sort them, which is fine for the sizes they are for.

## 16. Multipart uploads

For a value too large to upload in one request from a client, or one where a failed part should be
retried alone. (An application that streams a large value itself uses section 14, which does this
inside the s3 driver.)

| Operation | Result |
|---|---|
| start(key, content type) | An **upload**: the key and an id (opaque text the driver made: at most 1,024 printable ASCII characters without spaces), which the application stores or hands to its client and takes back |
| part URL(upload, part number, exact size, expiry) | A signed URL that accepts one `PUT` of exactly that many bytes for that part (rules of section 12; a part has no content type). The answer's `ETag` header is the part's tag |
| write part(upload, part number, stream, exact size) | The application writes a part itself; answers the part's tag. (The s3 driver holds the part in memory unless the stream can seek) |
| complete(upload, parts) | Given every part's number and tag, in ascending order of number: the parts become the value, atomically for readers. Answers the value's size |
| abort(upload) | Discards the upload and its parts. Aborting an unknown or finished upload is not an error |
| abort uploads started before(moment) | Aborts every unfinished upload of the store started before the moment; answers how many |

Rules:

1. Part numbers are 1 to 10,000. A part written again under the same number replaces the earlier
   one. Numbers need not be consecutive; the value is the parts in ascending order.
2. Every part but the last is at least 5 MiB, checked at completion (`s3` by S3, the others by the
   driver).
3. **The size bound is checked at completion:** the parts' sizes are added up, and a total over
   `maxStreamBytes` is refused like an oversized `put`; the upload is then aborted by the driver,
   since nothing can make it smaller. On s3 the parts were stored until that moment (S3 has no way
   to refuse a part by the total), which is why the application signs part URLs only for uploads it
   decided to allow, with exact sizes.
4. A tag that does not match the stored part, a part that was never written, parts out of order or
   an empty list is refused like a bad key, and the upload stays open.
5. Completing, signing for or writing to an upload that does not exist (never started, aborted,
   completed) is the **upload not found** outcome, a typed failure.
6. Until completion the key's earlier value, if any, is untouched and readable.
7. Holding an upload's id gives a client nothing by itself: every operation above is the
   application's, and only a signed part URL reaches the store.

### 16.1 Driver notes

- **s3:** `CreateMultipartUpload`, `UploadPart` (signed with `content-length`), `ListParts` to add
  up the sizes and check the tags, `CompleteMultipartUpload`, `AbortMultipartUpload`,
  `ListMultipartUploads` under the store's prefix. A tag is S3's `ETag`, accepted with or without
  its quotes.
- **folder:** an upload is the hidden folder `.uploads/<id>/` (a key cannot start with a dot):
  `meta` holds the key, the content type and the start time; each part is a file and its tag. The
  id is 128 random bits in hexadecimal. Completion concatenates the parts into the hidden temporary
  file and moves it into place.
- **memory:** the same in a map.
- The memory and folder tag of a part is the first 32 hexadecimal digits of the SHA-256 of its
  bytes, in double quotes.

### 16.2 What the client does

It asks the application to start, receives part URLs (as many as it needs, in any order, more
later if one expires), `PUT`s each part and keeps the `ETag` header of each answer, then tells the
application the numbers and tags. The application completes, and only then treats the value as
there. The application decides who may start an upload, how large, and to which key.

### 16.3 Abandoned uploads

A client that goes away leaves parts that are stored, and on S3 billed, but never visible. Two
things clean them, and an S3 deployment should have both:

1. **The module's clean-up loop** (`object-stores-upload-cleanup`, a background loop of the
   application; no timer in the process beyond that). Every
   `object-stores.uploads.cleanup-interval`, spread by a tenth of it so that replicas do not run in
   step, it aborts the uploads started more than `object-stores.uploads.max-age` ago in every store
   that supports multipart uploads and has clean-up on (the default); the first run is at start-up.
   A store that fails is logged
   at `WARN` and the others are still cleaned; the run then counts as failed, which the loop's
   health check (informational) shows. No lock is taken: aborting is idempotent, so replicas that
   overlap do no harm. On s3 it needs `s3:ListBucketMultipartUploads` on the bucket and
   `s3:AbortMultipartUpload` on its objects.
2. **An S3 lifecycle rule**, which works while the service is down and costs nothing. The operator
   sets it on the bucket (the framework does not change bucket configuration):

   ```json
   {"Rules": [{"ID": "abort-abandoned-uploads", "Status": "Enabled", "Filter": {"Prefix": ""},
     "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 2}}]}
   ```

   With the rule in place, or where the role may not list uploads, the store is built with
   clean-up off and the loop skips it.

`max-age` must be longer than the longest upload the application allows: an upload older than it
is aborted even if a client is still sending parts, exactly as S3's rule does.

## 17. Security rules

1. **No path traversal.** Every operation takes keys by section 2 only, on every driver, and the
   signed routes check the key again after the signature. A listing prefix and a download name are
   held to the same characters. The folder driver's `os.Root` (Go) refuses any path that leaves the
   directory whatever its text.
2. **One key, one method, one store, one shape per URL**, all inside the signature (sections 12
   and 13.2). A write URL also fixes the content type and the exact size.
3. **Tenancy is the application's, as before.** The store has no client scoping today and this
   amendment adds none. An application that serves several clients puts the client id in the key as
   a segment of its own, takes it from the `Context` and never from request input, and builds a
   listing prefix the same way, **ending with `/`** (`clients/c1` is also a prefix of
   `clients/c10/...`). A signed URL names one whole key, so a URL for one client's value cannot be
   turned into another's.
4. **The application authorises, then signs.** Signing is not a permission check: the route or
   use case that asks for a URL checks the caller's permission and client first. Whoever holds the
   URL has the access until it expires; choose the shortest expiry the client can work with.
5. **URLs are credentials.** The framework never logs a signed URL and never puts one on a span;
   the value that carries one prints as `[signed url]` in a log line or a formatted string. The
   access log and the request span of the signed routes carry the path, never the query string.
   Applications must not log them either, and must not put them in an event or an audit row.
6. **The signing key is a secret setting** (never in code, in the repository or in a log), with a
   current and a previous key for rotation. Comparison is constant-time. S3 URLs are signed by the
   role's credentials, which the framework never sees.
7. **Uploaded bytes are untrusted.** The content type on a value is what the uploader was allowed
   to claim, not what the bytes are. The signed read route answers with `nosniff`, a sandboxing
   policy and `no-store`. An application that serves uploads to other users validates them first
   (size, type by inspection, a virus scan where that matters), which is not the store's job.
8. **The signed routes take no session**, so the session CSRF rules do not apply to them and a
   cross-origin `PUT` with a valid signature is accepted: the signature is the authority.

## 18. Not in this amendment

- **Tracing.** The tracing contract lists spans for object-store calls as not built; they stay so.
  The signed routes are requests like any other and get the request span.
- Form (POST policy) uploads and with them a size *range* on S3.
- `Range` requests on the application routes (S3 honours them on its own URLs).
- Listing with a delimiter ("folders"), modified times, content types or other metadata in a
  listing; copying or moving a value; object versions; conditional writes.
- A per-client view of a store, encryption settings, retention of values (an S3 lifecycle rule, or
  the application's own job).
- A separate public endpoint for signing on an S3-compatible service that browsers reach at another
  address than the application does.
- Changing bucket configuration (CORS, lifecycle) from the framework.
- Metrics for the new operations.

## 19. Go (built 2026-12-03)

Package `objectstore`: `Store` is unchanged. The four capabilities are the optional driver
interfaces `Presigner`, `Streamer`, `Lister` and `Multiparter`; applications call the package
functions, which check the arguments and answer `ErrUnsupported` (wrapped, naming the store) for a
driver without the interface:

| Capability | Functions |
|---|---|
| Signed URLs | `ReadURL(ctx, store, key, ReadURLOptions{Expires, DownloadAs})`, `WriteURL(ctx, store, key, WriteURLOptions{ContentType, Size, Expires})`, both `(SignedURL, error)`; `SignedURL{Method, URL, Headers, ExpiresAt}` |
| Streaming | `Open(ctx, store, key) (Stream, bool, error)` with `Stream{Body, Size, ContentType}`; `Write(ctx, store, key, reader, WriteOptions{ContentType, Size})` (`Size` 0: not known) |
| Listing | `List(ctx, store, ListOptions{Prefix, After, Limit}) (Page, error)` with `Page{Entries, Next}`, `Entry{Key, Size}` |
| Multipart | `StartUpload`, `PartURL`, `WritePart`, `CompleteUpload`, `AbortUpload`, `AbortUploadsBefore`; `Upload{Key, ID}`, `Part{Number, ETag}` |

Failures: a refused argument wraps `ErrInvalidArgument`, a service failure `ErrStore`, as before;
new are `ErrUnsupported` and `ErrUploadNotFound`, and from verification `ErrSignedURL` and
`ErrSignedURLExpired`. For drivers: `CheckDownloadName`, `CheckPrefix`, `CheckStreamSize`,
`CheckParts` and `BareETag`. Limits: `MaxStreamBytes(n)` on `Memory`, `Folder`
and `s3store.Bucket`; `s3store.UploadCleanup(false)`. The signed routes are
`objectroutes.New(b, stores)` in `objectstore/objectroutes` (the only package here that imports
`httpfw`), over `Stores.VerifySignedRequest`. The tests are section 6. Go-shaped points: a streamed
value's `Size` is `-1` when an S3-compatible service sends no `Content-Length` (S3 always does); the
folder driver removes an upload's `meta` file first when it aborts, so that a part arriving during
the abort finds no upload.

## 20. Decisions, confirmed by the owner 2026-12-03

Confirmed, with one change. Decision 2 was asked with its alternative
(adding "up to N bytes" uploads by POST policy) and kept: exact size only. Decision 6 was changed:
the random signing key is for `APP_ENV` `local` and `test` only, and elsewhere a store that signs
needs `object-stores.signed-urls.key` or start-up fails (section 13.5). The rest stand as built.

The plan's N7 row fixed: presigned read and write URLs with expiry, content type and size bounds;
multipart with clean-up; streaming; listing; the same on `memory` and `folder` by signed
application routes; nothing on the platform; URLs first. This amendment adds:

1. **`Store` does not change.** The capabilities are optional driver interfaces behind package
   functions, with an *unsupported* outcome, so no existing driver, caller or test fake breaks
   (sections 10, 19).
2. **A write URL fixes the exact size, at least 1 byte**, rather than a maximum, because that is
   what S3 enforces on a `PUT`; no POST-policy uploads (section 12).
3. **A second limit, `maxStreamBytes`** (default 5 GiB; `maxBytes` on memory), beside `maxBytes`
   (section 11).
4. **Expiry 1 second to 7 days, default 15 minutes**, with the stated caveat that role credentials
   end an S3 URL sooner (sections 11, 12.1).
5. **The application-route URL format `v=1`**: the key in the query, ten signed fields, HMAC-SHA256,
   a `kid` (section 13).
6. **The signing key is optional when `APP_ENV` is `local` or `test`**: without it a process signs
   with a random key of its own. Elsewhere it is required (owner ruling; section 13.5).
7. **Unknown query parameters are ignored** by the signed routes, and a refusal is one code,
   `SIGNED_URL_INVALID`, that does not say which part was wrong; only a URL whose signature is right
   is told `SIGNED_URL_EXPIRED` (section 13.3).
8. **The read route's three protective headers, `HEAD` answered, no `Range`** (section 13.4). An S3
   URL does not answer `HEAD`, since S3 signs the method.
9. **A download name** on read URLs (section 12).
10. **Listing is by key order with a key as the cursor, and answers the key and the size only**
    (section 15).
11. **S3's part rules (5 MiB minimum, 10,000 parts) on every driver** (section 16).
12. **Clean-up of abandoned uploads is on by default** (24 hours, hourly and once at start-up, no
    lock), and the lifecycle rule is asked of the operator as well (section 16.3).
13. **The s3 driver streams by its own multipart loop** with parts in memory, instead of taking the
    SDK's upload manager as a dependency (section 14).
14. **The value that carries a signed URL prints redacted** (section 17).
15. **The settings sit under `object-stores.*`**, a component that until now only refused keys
    (section 13.5).

## 21. Open questions

1. Should the framework offer a per-client view of a store (every key under a segment taken from the
   `Context`), so that rule 17.3 is held by a type instead of by each application?
2. Mail: a link in a mail usually has to work longer than role credentials do. *Answered
   2026-12-03 (owner):* the [mail contract](mail.md) section 11 now requires the redirect route of
   section 12.1. Whether the framework provides that route for a link that works without a sign-in
   was ruled the same day: it does (mail contract ruling 12).
3. An S3-compatible service in local development that browsers reach at another address than the
   application does needs a public endpoint for signing. Wanted, or is `folder` the answer locally?
4. Are POST-policy uploads (a size range on S3) wanted for clients that cannot know the size?
5. Rust: the same amendment. Java was built 2026-12-04 (section 22) and checks the worked example
   of section 13.2 in a test of its own; the shared vector for section 13
   (`conformance/objectstore/`) is still to be written.
6. Spans and metrics for object-store calls (tracing contract).

## 22. Java (built 2026-12-04)

`ObjectStore` is unchanged. The four capabilities are the optional driver interfaces `Presigner`,
`Streamer`, `Lister` and `Multiparter` in `framework-objectstore`; applications call the static
methods of `ObjectStoreCapabilities`, which check the arguments and throw
`ObjectStoreUnsupportedException` (an `UnsupportedOperationException` naming the store) for a driver
without the interface: `readUrl`, `writeUrl` (a `SignedUrl` record: method, URL, headers, expiry),
`open` (`Optional<ObjectStream>`: body, size, content type), `write`, `list` (`Page` with
`Page.Entry`), `startUpload`, `partUrl`, `writePart`, `completeUpload`, `abortUpload`,
`abortUploadsBefore` (`Upload`, `Part`). Options are records (`ReadUrlOptions`, `WriteUrlOptions`,
`WriteOptions`, `ListOptions`, `PartUrlOptions`). The driver checks of section 19 are there too
(`checkDownloadName`, `checkPrefix`, `checkStreamSize`, `checkParts`, `bareEtag`, `checkUpload`).
Limits: `withMaxStreamBytes` on `ObjectStoreFactories.memory()`, `folder(...)` and
`S3ObjectStores.s3(...)`; `withUploadCleanup(false)` on the last. The settings of section 13.5 are
`ObjectStoresModule.SIGNED_URLS_KEY`, `SIGNED_URLS_PUBLIC_BASE_URL`, `SIGNED_URLS_PATH`,
`UPLOADS_MAX_AGE` and `UPLOADS_CLEANUP_INTERVAL`, and the loop is `CLEANUP_LOOP`. The signed routes
are `ObjectRoutesModule` in the module `framework-objectstore-routes` (the only object-store module
that depends on `framework-http`), over `ObjectStores.verifySignedRequest`, `signedPath` and
`maxSignedBody`; it is a module the application adds, where Go mounts a route table.

Java-shaped points:

- Failures: a refused argument is `IllegalArgumentException` and a service failure
  `ObjectStoreException`, as before. **Upload not found** (section 16, rule 5) is not an exception
  but the sealed `UploadResult<T>`: `Done(value)` or `NotFound(store, key)`, which `partUrl`,
  `writePart` and `completeUpload` answer. The verdict on a signed request is the sealed
  `SignedUrlCheck`: `Allowed(SignedRequest)`, `Expired(expiredAt)` or `Invalid(reason)`.
- `auth.public-base-url` is read as the default of `object-stores.signed-urls.public-base-url`
  from the application's settings when a module declared it, so `framework-objectstore` does not
  depend on `framework-auth`.
- The s3 driver's `writePart` always holds the part in memory (the SDK resends the body on a retry),
  so a part the application writes itself is at most 2 GiB; parts sent by a client to a part URL
  are not limited by this. A streamed value's size is `-1` when an S3-compatible service sends no
  `Content-Length`, as in Go.
- The folder driver keeps the layout of section 16.1 byte for byte (the `meta` file is the key, the
  content type and the start time in seconds, a line each), so a Java and a Go process can share an
  unfinished upload in one folder. Its whole-value `put` writes the content type before the value,
  as it did before the amendment; a streamed write and a completed upload write it after.
- The routes answer `HEAD` themselves with the headers of a `GET` and no body (the stream is closed
  without being read).
