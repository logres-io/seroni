---
name: flowcatalyst-object-store
description: Use when storing, serving, uploading or downloading a file in an application built on the FlowCatalyst framework (Go `objectstore`, Java `seroni-core` `ObjectStores`, Rust `seroni-objectstore` `ObjectStores`, TypeScript `@seroni/objectstore` `ObjectStores`), such as a photo, a document, a report, an export, an upload from a browser or a phone, a download link. Covers put and get, streaming, signed read and write URLs, multipart uploads, listing, keys per client, the drivers and the signing key, and what must never be done with a signed URL.
---

# Storing and serving files

A file is a value in an **object store**: bytes with a content type, under a key. Stores are named
in code, each with a driver, and every driver keeps the same contract, so code that passes on
memory behaves the same on S3. Do not call the AWS SDK yourself, and do not write files to the disk
of a deployed service.

Full page: <https://docs.logres.io/framework/core/object-stores/>.

All four languages have every operation below. In Java the capabilities are static methods of
`ObjectStoreCapabilities` (`readUrl`, `writeUrl`, `open`, `write`, `list`, `startUpload`, `partUrl`,
`writePart`, `completeUpload`, `abortUpload`), with `ObjectRoutes.mount` in `seroni-http`. In
Rust (`seroni-objectstore`) they are free functions (`read_url`, `write_url`, `open_stream`,
`write_stream`, `list`, `start_upload`, `part_url`, `write_part`, `complete_upload`, `abort_upload`)
taking `&dyn ObjectStore`, with `routes::mount` (feature `routes`) for signed routes. In
TypeScript (`@seroni/objectstore`) they are functions answering a `Result` (`readUrl`, `writeUrl`,
`openStream`, `writeStream`, `listObjects`, `startUpload`, `partUrl`, `writePart`,
`completeUpload`, `abortUpload`) taking the `ObjectStore`, with `objectStoreRoutes(stores)`.

## Before you start

1. Find the stores the application already builds (Go `objectstore.Build` with
   `objectstore.WithStore`, Java `ObjectStores.declare(app)` and `ObjectStores.builder(boot).store(...)`,
   Rust `app.module(ObjectStoresModule)` and `ObjectStores::builder`, TypeScript
   `app.module(ObjectStoresModule)` and `ObjectStores.builder().store(...).build(boot)`) and use one of them.
2. Decide the key from values your code controls: the client id, your own ids, a date. A key is 1 to
   512 characters, segments separated by one `/`, each of letters, digits, `.`, `-` and `_`.
3. Store the key in the row that refers to the file, or derive it from that row's id. A store cannot
   be searched.
4. Decide who moves the bytes, your code or the client. That chooses the operation.

## Choosing the operation

| The value | Who moves the bytes | Use |
|---|---|---|
| Fits the whole-value limit (64 MiB), already in memory | your code | Go `Put`, `PutObject`, `Get`, `GetObject`; Java `put`, `get`, `read`; Rust `ObjectStore::{put, put_object, get, get_object}`; TypeScript `put`, `putObject`, `get`, `getObject` |
| Large, or produced piece by piece (an export) | your code | Go `objectstore.Write` and `objectstore.Open`; Java `write`, `open`; Rust `write_stream`, `open_stream`; TypeScript `writeStream`, `openStream` |
| Read by a browser, a phone or through a link | the client | Go `objectstore.ReadURL`; Java and TypeScript `readUrl`; Rust `read_url` |
| Up to 5 GiB, one request is acceptable | the client | Go `objectstore.WriteURL`; Java and TypeScript `writeUrl`; Rust `write_url` |
| Large, on a connection where one request may fail | the client | multipart upload: Go `StartUpload`, `PartURL`, `CompleteUpload`, `AbortUpload`; Java and TypeScript camelCase; Rust `start_upload`, `part_url`, `complete_upload`, `abort_upload` |
| The keys under a prefix (a clean-up, an export of one client) | your code | Go `objectstore.List`; Java `list`; Rust `list`; TypeScript `listObjects` |

These take the store; a driver that lacks one answers `objectstore.ErrUnsupported` (Java
`ObjectStoreUnsupportedException`, Rust `ObjectStoreError::Unsupported`, TypeScript an error of kind
`unsupported`). An unknown upload is `ErrUploadNotFound` (Java `UploadResult.NotFound`, Rust
`ObjectStoreError::UploadNotFound`, TypeScript kind `upload-not-found`).

```go
u, err := objectstore.WriteURL(ctx, s, k, objectstore.WriteURLOptions{ContentType: "image/jpeg", Size: int64(len(jpeg)), Expires: 5 * time.Minute})
```
```java
SignedUrl u = ObjectStoreCapabilities.writeUrl(s, k, WriteUrlOptions.of("image/jpeg", jpeg.length).withExpiry(Duration.ofMinutes(5)));
```
```rust
let u: SignedUrl = seroni_objectstore::write_url(&*s, k, WriteUrlOptions::new("image/jpeg", jpeg.len() as i64).with_expires(Duration::from_secs(300))).await?;
```
```ts
const u = await writeUrl(s, k, { contentType: "image/jpeg", size: jpeg.byteLength, expiresMs: 5 * 60_000 });
```

Give the client the method, the URL and the headers. It sends exactly that request, with a body of
exactly the signed size. A listing, a page at a time:

```go
page, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base + "/", After: after, Limit: 2})
```

Pass `page.Next` (Java `page.next()`, Rust and TypeScript `page.next`) as `After` / `after` to read on, and stop when empty.

## Choosing the driver

| Driver | Go | Java | Rust (`seroni-objectstore`) | TypeScript | Where |
|---|---|---|---|---|---|
| `s3` | `s3store.Bucket(bucket, ...)` | `S3ObjectStores.s3(bucket)` | `S3Store` (feature `s3`) | `s3Store(bucket)` | every deployed environment; bucket must already exist |
| `folder` | `objectstore.Folder(dir)` | `ObjectStoreFactories.folder(dir)` | `FolderStore` | `folderStore(dir)` | your own machine; refused unless `APP_ENV` is `local` or `test` |
| `memory` | `objectstore.Memory()` | `ObjectStoreFactories.memory()` | `MemoryStore` | `memoryStore()` | tests |

S3 verifies its own signed URLs. `memory` and `folder` serve theirs from the application: mount
`objectroutes.New(stores)` (Java `ObjectRoutes.mount(stores, routes)`, Rust `seroni_objectstore::routes::mount(&mut router, stores)`,
TypeScript `objectStoreRoutes(stores)`)
and set `object-stores.signed-urls.public-base-url`. `object-stores.signed-urls.key` is a secret, so
it comes from the environment. Without it a process signs with a random key, allowed only when
`APP_ENV` is `local` or `test`; set it there too when several processes share one folder.

## Rules

- **Check first, then sign.** Signing is not a permission check: the route or use case checks the
  caller's permission and client exactly as it would before returning the bytes itself.
- **Build the key from the `Context` and your own ids, never from request input.** A signed URL is
  only as safe as the key you signed, and an uploaded file's name is often not a valid key. Keep the
  original name in a column.
- **The client id is a segment of every key** in a service with several clients, because a store has
  no notion of a client.
- **A listing prefix built from a client id ends with `/`.** The prefix is a prefix of the text, so
  `clients/c1` also matches `clients/c10/...`.
- **A write URL states the content type and the exact size in bytes** (at least 1). Ask the client
  for the size, decide whether it is allowed, then sign: there is no "up to N bytes" URL.
- **Use the shortest expiry the client can work with** (1 second to 7 days, 15 minutes by default),
  because anyone who obtains the URL has the access until then. An S3 URL also dies when the role's
  credentials expire, so a link that must live for days points at a route of your own that checks
  the reader and redirects to a fresh URL.
- **A `SignedURL` (Java, Rust and TypeScript `SignedUrl`) is a credential.** Never log it, and never put it on a
  span, in an event or in an audit row. It prints as `[signed url]`, but its URL is plain text.
- **Never proxy large bytes through a handler, never hand a client AWS credentials**, and never sign
  with a second AWS client: the bytes travel between the client and the store.
- **A large value is `Write` and `Open` (Rust `write_stream` and `open_stream`, TypeScript
  `writeStream` and `openStream`)**, not `Put` and
  `Get` with a raised `MaxBytes`: the whole-value limit protects the memory of every replica. The
  stream limit (`MaxStreamBytes`, Java `withMaxStreamBytes`, TypeScript `maxStreamBytes`, 5 GiB) is separate.
- **In a multipart upload every part but the last is at least 5 MiB**, the client reports each
  part's `ETag`, and the value exists only after `CompleteUpload` / `complete_upload`. Keep the
  `Upload` in your own table between requests.
- **Do not add a timer or a sweep for abandoned uploads.** The module's loop aborts them after
  `object-stores.uploads.max-age`; an S3 bucket also gets the lifecycle rule on the docs page.
- **Uploaded bytes are untrusted**, and the content type is what the uploader claimed. Validate the
  size and the real type before you serve an upload to other users.
- **A put is not part of a database transaction, and a use case writes no file.** Put the object
  under a new, unique key first, then run the use case that commits the row with that key: a failed
  commit leaves an unused object, which breaks nothing.
- **Absent is not an error.** A missing key is `found == false` (Go), empty `Optional` (Java),
  `None` (Rust) or `undefined` (TypeScript). A store failure (`ErrStore`, `ObjectStoreException`,
  `ObjectStoreError::Store`, kind `store-failure`) is not retried; a refused key, type or size
  (`ErrInvalidArgument`, `IllegalArgumentException`, `ObjectStoreError::InvalidArgument`, kind
  `invalid-argument`) is a bug.
- A browser reaches an S3 URL only when the bucket's CORS allows the application's origin, `GET`,
  `PUT` and the `Content-Type` header, and exposes `ETag`. The framework does not change the bucket.

## When you are done

- A test builds the stores with the memory driver. For signed URLs it sets
  `OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL` to the test server's address and mounts the signed
  routes.
- A test shows that a caller without the permission, or of another client, gets no URL and no
  listing of this client's keys.
- No log line, event, audit row or stored record holds a signed URL.
- The row that refers to the file holds its key, and the object is written before the row commits.
- If public behaviour changed, the application's own documentation says so.
