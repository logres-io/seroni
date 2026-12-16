---
name: flowcatalyst-ingestion
description: Use when defining FlowCatalyst data ingestions, choosing a source kind (built-in, standalone Apache Camel Kamelet, Java extension, or camel-route), binding per-environment config and client secrets, or deploying Kamelet bundles to the ingestor runtime.
---

# Data ingestion and Camel Kamelets

Bring external data into FlowCatalyst as dispatch jobs or platform events using definition files
(`logres ingest apply`) and the ingestor runtime.

## Choose the right source kind

| Source kind | When to use | Deployment |
|---|---|---|
| Built-in (`http`, `sftp`, `s3`, `sqs`, `rabbitmq`, `database-poll`, `api-poll`) | Default choice whenever a built-in protocol fits: hardened commit semantics, watermarks/cursors, sidecar signature verification and SSRF checks | Built into `ingestor-runtime` |
| Standalone Camel Kamelet (`kamelet-<name>`) | Enterprise protocols beyond the built-ins (Kafka, Debezium PostgreSQL CDC, SMB, SOAP, MLLP, ActiveMQ) or reusable custom sources without writing Java; runs standalone with no Kubernetes | Drop `*-source.kamelet.yaml` or a shaded Kamelet bundle JAR (`META-INF/kamelets/`, manifest `Ingestor-Extension-Api: 1`) into `INGEST_EXTENSIONS_DIR` or `INGEST_EXTENSIONS_MANIFEST` |
| Java extension | Bespoke vendor APIs with complex multi-call state or a Java SDK | Extension JAR in `INGEST_EXTENSIONS_DIR` or `INGEST_EXTENSIONS_MANIFEST` |
| `camel-route` | Anchor-only escape hatch for a one-off YAML route | Enable `INGEST_CAMEL_ROUTES_ENABLED=true` |

## Definition file pattern

Keep definition files environment-agnostic by referencing a per-environment configuration entry
(`config: <key>`) instead of hard-coding environment URLs or secret names:

```yaml
application: partner-ingest
client: acme
code: partner-feed
name: Partner feed
source:
  kind: kamelet-http-feed-source
  config: partner-feed
split:
  kind: json
  arrayPath: $.items
target:
  kind: EVENT
  code: partner-ingest:feed:item:received
  batchSize: 100
```

## Rules

- **Prefer built-in kinds before Kamelets, and Kamelets before `camel-route`.** Built-in kinds own
  exact commit/rejection behavior (`.done`/`.rejected`, SQS delete-after-dispatch, transactional
  watermarks), while Kamelets give typed forms and client-scoped secret binding without anchor-tier
  `camel-route` privileges.
- **Mark every Kamelet secret property with `format: password`.** The ingestor maps `format: password`
  to a `SECRET` field so the platform renders a password input, enforces `bind-secrets`, injects the
  secret through per-route properties rather than endpoint URIs, rotates it automatically and redacts
  it from traces.
- **Bundle extra Camel components offline in a shaded JAR.** Remote Kamelet fetching and runtime Maven
  downloads are disabled in production; package `META-INF/kamelets/*-source.kamelet.yaml` with the
  needed `camel-*` components and manifest header `Ingestor-Extension-Api: 1`, then pin its SHA-256 in
  `INGEST_EXTENSIONS_MANIFEST`.
- **Set `flowcatalyst.io/payload-identity` on custom Kamelets.** A deterministic Camel Simple
  expression (never payload content alone) enables 7-day job/event deduplication across retries and
  lease hand-overs.
- **Never commit secret values or environment URLs in definition files.** Use `config: <key>` (or
  `config: true`) and manage values per environment through the console, API or `logres ingest config`.
- **Keep `INGEST_RUNTIME_ID` unique per running node and set ECS `stopTimeout` to 60 seconds.** Clean
  shutdown releases single-owner leases immediately instead of waiting for lease expiry.

## Done means

- The ingestion definition passes `logres ingest apply --dry-run` with no validation errors.
- Per-environment config and client secrets (or `aws-sm://` / `aws-ps://` references) are configured
  for every target client.
- For Kamelet sources, the runtime starts cleanly (verifying all declared `camel:*` dependencies),
  reports `kamelet-<name>` in `/api/ingestion-source-kinds`, and passes connection-test settings and
  secret validation.

## Docs

- Ingestion overview: https://docs.logres.io/concepts/ingestion/
- Using Camel Kamelets: https://docs.logres.io/guides/ingestion/kamelets/
- Writing Java extensions: https://docs.logres.io/guides/ingestion/extensions/
- Definition files and sets: https://docs.logres.io/guides/ingestion/definitions-and-sets/
- Ingestor runtime and fleet operations: https://docs.logres.io/platform/ingestor/ and
  https://docs.logres.io/operations/ingestor-fleet/
