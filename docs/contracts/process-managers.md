# Specification: Process Managers, Scenarios & Per-Client Flow Selection

Status: **Approved 2026-12-11 — implementation in progress**  
Scope: `flowcatalyst-go` (platform coordinator, Scenarios, `INTEGRATION` ownership, console UI), `ingestor` / `function-api` (JVM Function SDK), `flowcatalyst-framework` (Go/Java/Rust/TypeScript in-app Process Managers & SDK client), `acme/mono-repo` (dedicated `Processes` admin pages & Scenario Picker UI).

---

## 1. Motivation & Relationship to Durable Workflows

FlowCatalyst now ships **Durable Workflows** (`go/workflow`, Java `framework-data`, Rust `fw-workflow`, TypeScript `@seroni/workflow`) for **command-started, imperative** long-running flows owned by one application (approvals, onboarding, sagas started by `wf.Start(...)`).

Real B2B operational systems — especially across logistics, fulfilment, billing, and partner integrations — also have a second, distinct orchestration pattern: the **Process Manager**.

A Process Manager is **event-driven and correlation-based**:
- It **listens** to domain events (and optional scheduled/timeout triggers) from one application or across many systems.
- It **resolves** whether an incoming event starts a new process instance or matches an existing running instance via one or more **correlation keys** (which can grow dynamically over the process's lifetime: `order_id` → `shipment_id` → `invoice_id`).
- It **evaluates** where that instance currently is (including out-of-order events, multi-event join barriers, and any-state cancellations).
- It **emits 0..N `DispatchJob`s** (and optional domain events) atomically with its state transition.
- It **deterministically generates Mermaid diagrams** showing incoming events, states, barriers, timeouts, and outgoing `DispatchJob`s.

### Why keep Processes separate from Workflows?

| Dimension | Durable Workflows (`Workflows`) | Process Managers (`Processes`) |
|---|---|---|
| **Start mechanism** | Imperative (`wf.Start(...)` in a use case) | Reactive (incoming subscribed event matches a trigger) |
| **Lookup** | `run_id` or single active `WaitState` token | Multi-key correlation index (`order_id`, `shipment_id`, …) |
| **Primary side effects** | Local DB writes + external HTTP steps | Emitting `DispatchJob` commands to apps, functions, or webhooks |
| **Multi-event handling** | Explicit `WaitState` token branches | State-specific handlers, `ANY_STATE` handlers, join barriers, out-of-order `Defer` |
| **Customization / multi-tenancy** | Fixed in application code | **Scenarios** with per-client selectable/overridable flows (default vs. shared variants vs. `client_code` custom JVM Functions) |
| **UI navigation** | Dedicated **Workflows** section | Dedicated **Processes** section (in Platform Console and in-app admin) |

> [!NOTE]
> Even though **Workflows** and **Processes** are separate concepts in APIs and UI (avoiding operator confusion), they share the same proven engineering foundations: explicit finite state machines (no replay), PostgreSQL advisory locking, weekly TSID partitioning, immutable transition logs, durable timers via `scheduledFor` + `max-sleep-hop`, payload redaction with audited reveal, and live Mermaid highlighting.

---

## 2. Core Concepts & Naming

### 2.1 Entities & ID Prefixes

All new platform entities follow FlowCatalyst's 3-character TSID prefix convention (`internal/tsid/tsid.go`):

| Concept | Prefix | Code format | Meaning |
|---|---|---|---|
| **Scenario** | `pms_` | `{app}:{subdomain}:{scenario}` | A named orchestration slot / contract declared by an application (e.g., `fulfil:orders:fulfilment-lifecycle`). |
| **Process Manager** | `pmm_` | `{ownerApp}:{subdomain}:{name}` | An executable event-driven state machine owned by an `APPLICATION` or `INTEGRATION` application. |
| **Process Manager Version** | `pmv_` | — | Immutable snapshot of a Process Manager's graph, Mermaid body, and executor target. Active instances stay pinned to their version. |
| **Process Instance** | `pmi_` | — | One live or historical execution of a Process Manager version for one `client_id`. |
| **Process Catalog Doc** | `prc_` | `{ownerApp}:{subdomain}:{name}` | Existing `msg_processes` row, automatically synced with the Process Manager's generated Mermaid diagram. |

### 2.2 Three Execution Modes, One Contract

Every Process Manager shares **one static Process Graph** (states, trigger events, correlation extractors, barriers, timeouts, declared dispatch targets) and runs via one of three executors:

```mermaid
flowchart LR
  subgraph Hosting["Execution Modes (same Graph, same Mermaid, same UI)"]
    direction TB
    DECL["1. Declarative\nInline in fc-server\n(routing, joins, timers,\ntemplate dispatch)"]
    JVM["2. Function-Backed (Default for custom)\nStateless JVM Function on Ingestor\n(or Wasm Function) +\nfc-server atomic coordinator"]
    SVC["3a. Remote Service Handler\nGo / Java / Rust deployment\n(same Decision contract)\n---\n3b. Self-Hosted In-App\nflowcatalyst-framework\n(app Postgres + local tx)"]
  end

  Events["Platform Events"] --> Router["Scenario Router\n(per client_id binding)"]
  Router --> Coord["fc-server Coordinator\n(pm_instances · pm_correlations\npm_transitions · pm_seen_events)"]
  Coord --> DECL
  Coord -->|Decision RPC| JVM
  Coord -->|Decision RPC| SVC
  Coord -->|atomic platform tx| Out["DispatchJobs +\nEvents + Timers"]
```

1. **Declarative (`EXECUTOR_DECLARATIVE`)**: Evaluated inline inside `fc-server`. Ideal for straightforward event → state → `DispatchJob` routing, multi-event join barriers, SLA escalations, and simple field mappings with zero external hop.
2. **Function-Backed (`EXECUTOR_FUNCTION`) — Primary default for custom & `client_code` flows**:
   - Runs primarily as a **Java 25 JVM Function** on the ingestor runner (also supports Go/Rust/TS Wasm functions).
   - **State and coordination stay in `fc-server`**: the function is completely stateless (no Postgres pool, no migrations, no locks, no outbox inside the jar) and returns a typed `Decision` that `fc-server` validates and commits atomically with all emitted `DispatchJob`s.
   - Uses existing Function **versions & `live` alias promotion** for zero-downtime rollout and instant rollback.
   - Can still use declared read-only databases or allowed HTTP hosts if enrichment is needed during a transition decision.
3. **Full Deployment (`EXECUTOR_REMOTE_HTTP` or `EXECUTOR_SELF_HOSTED`) — For very busy or local-DB-coupled processes**:
   - **Remote Decision Handler (`EXECUTOR_REMOTE_HTTP`)**: A dedicated Go, Java 25, or Rust service exposes a signed webhook implementing the exact same `Decision` contract as a JVM Function, scaling horizontally while `fc-server` still coordinates state and console visibility.
   - **Self-Hosted In-App (`EXECUTOR_SELF_HOSTED`)**: Runs inside an application using `flowcatalyst-framework` (`go/process`, Java, Rust, TypeScript `@seroni/process` with its receiver in `@seroni/logres`) on the application's own Postgres when a transition must commit local domain tables atomically with process state or handle extreme local throughput. Syncs its `Process` Mermaid, `Scenario` metadata, and optional lightweight instance lifecycle events (`started`, `transitioned`, `ended` — zero PII payloads) to the platform.

---

## 3. Scenarios & Per-Client Flow Selection / Override

Scenarios let applications declare **what orchestration points exist** without hardcoding customer-specific branches (`if client == "acme"`).

### 3.1 Scenario Declaration (Synced from Application Code)

An application declares its Scenarios in Definition Sync (`POST /api/applications/{appCode}/process-scenarios/sync`):

```json
{
  "code": "fulfil:orders:fulfilment-lifecycle",
  "name": "Fulfilment lifecycle",
  "description": "Coordinates picking, packing, carrier booking, and delivery notifications after an order is released.",
  "inputEventTypes": [
    "fulfil:orders:order:released",
    "warehouse:picking:order:picked",
    "warehouse:picking:order:short-picked",
    "shipping:parcel:label:created",
    "shipping:parcel:delivery:completed",
    "fulfil:orders:order:cancelled"
  ],
  "allowedDispatchCodes": [
    "warehouse:pick-order",
    "warehouse:cancel-pick",
    "shipping:create-label",
    "fulfil:notify-customer",
    "ops:raise-exception"
  ],
  "defaultManagerCode": "fulfil:orders:standard-fulfilment"
}
```

### 3.2 Candidate Process Managers & Client Scoping

Any Process Manager (declarative, JVM Function in `client_code` / an `INTEGRATION` app, or full deployment) may declare:
- `scenarioCode`: `"fulfil:orders:fulfilment-lifecycle"` (optional — standalone cross-system processes don't have to belong to a Scenario).
- `availability`:
  - `GLOBAL` — available to any client entitled to the owning application (e.g., standard default or shared variants like *"Cold-chain fulfilment"*).
  - `CLIENT_SCOPED` (`clientIds: ["clt_acme"]` or `clientCodes: ["acme"]`) — visible **only** as a selectable candidate for those specific client(s) (typical for `client_code` custom JVM Functions!).

**Publish / Sync Validation against the Scenario Contract:**
When a Process Manager targets a `scenarioCode`:
- Every `dispatchCode` it declares MUST be permitted by either the Scenario's `allowedDispatchCodes` OR the owning `INTEGRATION` application's own dispatch targets (so a customer-specific integration can also dispatch to its own ERP adapter!).
- Every subscribed event type MUST exist (or be a valid 4-segment event type pattern) and the owning app must be permitted to subscribe to it.
- The graph MUST pass reachability, terminal-state, and Mermaid-generation checks.

### 3.3 Surfacing & Selecting in the Application UI

The application's own per-client settings screen queries the platform API:

```http
GET /api/process-managers/scenarios/{scenarioCode}/candidates?clientId={clientId}
```

Response includes:
- Scenario metadata (`code`, `name`, `description`)
- Currently active binding (`managerCode`, `managerVersion`, `boundBy`, `boundAt`, `isDefault`)
- Active draining summary (`drainingByManager`: e.g. `[{ managerCode: "fulfil:orders:standard-fulfilment", activeInstances: 12 }]`)
- Candidate list visible to `clientId` (default + `GLOBAL` variants + `CLIENT_SCOPED` flows matching `clientId`), each carrying:
  - `managerCode`, `name`, `description`, `ownerApplication`, `ownerApplicationType` (`APPLICATION` | `INTEGRATION`)
  - `executorKind` (`DECLARATIVE` | `FUNCTION` | `REMOTE_HTTP` | `SELF_HOSTED`)
  - `scope` (`DEFAULT` | `SHARED` | `CLIENT_CUSTOM`)
  - `mermaid` (ready to render as a live visual preview right in the picker!)

Selecting a flow calls:

```http
PUT /api/clients/{clientId}/process-scenarios/{scenarioCode}
{ "managerCode": "acme-int:fulfil:acme-qa-fulfilment" }
```
(Or `DELETE` to revert to the Scenario's `defaultManagerCode`.)

### 3.4 Runtime Routing & Safe In-Flight Draining

When an event arrives for `clientId`:
1. **Existing instances first:** The coordinator looks up all active `pm_instances` for `clientId` whose `(manager_id, manager_version)` listens to `eventType` and matches any extracted correlation key. Each matched **in-flight instance** receives the event under its pinned `(manager_id, manager_version)` — even if the client recently switched to a different flow!
2. **Starting new instances (Scenario-aware):**
   - If the event matches a `START_IF_MISSING` trigger on a Process Manager bound to a `scenarioCode`, the router checks the client's active Scenario Binding (falling back to `defaultManagerCode` if unbound).
   - **Only the active Process Manager for `(clientId, scenarioCode)` may create a new instance.** The default flow and a custom client override can **never** double-fire on the same starting event.
   - Non-scenario Process Managers evaluate directly for clients entitled to their owning application.

> [!IMPORTANT]
> Switching a client from Flow A to Flow B never corrupts or orphans active orders/trips: in-flight runs drain naturally on Flow A while all new events start on Flow B.

---

## 4. Unified Process Graph Model

Every Process Manager version stores one validated JSON `graph` document (whether authored declaratively, extracted from a JVM Function's `describe`, or synced from a Go/Java/Rust service):

```json
{
  "schemaVersion": 1,
  "code": "acme-int:fulfil:acme-qa-fulfilment",
  "name": "Acme QA-Hold Fulfilment",
  "description": "Adds mandatory QA inspection hold for high-value orders before carrier booking.",
  "scenarioCode": "fulfil:orders:fulfilment-lifecycle",
  "availability": "CLIENT_SCOPED",
  "clientCodes": ["acme"],
  "initialState": "awaiting_pick",
  "limits": {
    "maxActivePerClient": 5000,
    "maxTransitions": 128,
    "defaultTimeout": "168h"
  },
  "purgeWhenFinished": false,
  "stages": [
    { "key": "picking", "label": "Picking" },
    { "key": "qa", "label": "QA Inspection" },
    { "key": "shipping", "label": "Shipping" },
    { "key": "delivered", "label": "Delivered" }
  ],
  "states": {
    "awaiting_pick": {
      "stage": "picking",
      "timeout": { "after": "4h", "to": "escalated", "label": "pick SLA 4h" }
    },
    "qa_hold": {
      "stage": "qa",
      "timeout": { "after": "24h", "to": "escalated", "label": "QA SLA 24h" }
    },
    "awaiting_delivery": { "stage": "shipping" },
    "escalated": { "stage": "picking" },
    "compensating": { "stage": "picking" },
    "completed": { "terminal": true, "outcome": "COMPLETED", "stage": "delivered" },
    "cancelled": { "terminal": true, "outcome": "CANCELLED" },
    "failed": { "terminal": true, "outcome": "FAILED" }
  },
  "triggers": [
    {
      "eventType": "fulfil:orders:order:released",
      "from": ["*"],
      "whenMissing": "START_IF_MISSING",
      "correlate": [{ "key": "order_id", "path": "$.orderId" }],
      "mode": "FUNCTION",
      "allowedNextStates": ["awaiting_pick", "qa_hold"],
      "emitsDispatchCodes": ["warehouse:pick-order", "acme-int:request-qa"]
    },
    {
      "eventType": "warehouse:picking:order:picked",
      "from": ["awaiting_pick", "escalated"],
      "whenMissing": "DEFER_IF_MISSING",
      "deferMaxWait": "10m",
      "correlate": [{ "key": "order_id", "path": "$.orderId" }],
      "mode": "FUNCTION",
      "allowedNextStates": ["qa_hold", "awaiting_delivery"],
      "emitsDispatchCodes": ["acme-int:request-qa", "shipping:create-label"]
    },
    {
      "eventType": "acme-int:qa:inspection:passed",
      "from": ["qa_hold"],
      "whenMissing": "DEFER_IF_MISSING",
      "correlate": [
        { "key": "qa_ticket_id", "path": "$.ticketId" },
        { "key": "order_id", "path": "$.orderId" }
      ],
      "mode": "DECLARATIVE",
      "transition": {
        "to": "awaiting_delivery",
        "bindKeys": [{ "key": "shipment_ref", "path": "$.shipmentRef" }],
        "dispatch": [
          {
            "code": "shipping:create-label",
            "connection": "shipping-app",
            "messageGroup": "${keys.order_id}",
            "payload": {
              "orderId": "${keys.order_id}",
              "qaApprovedBy": "${event.approvedBy}"
            }
          }
        ]
      }
    },
    {
      "eventType": "shipping:parcel:delivery:completed",
      "from": ["awaiting_delivery"],
      "whenMissing": "IGNORE_IF_MISSING",
      "correlate": [
        { "key": "shipment_ref", "path": "$.shipmentRef" },
        { "key": "order_id", "path": "$.orderId" }
      ],
      "mode": "DECLARATIVE",
      "transition": {
        "to": "completed",
        "dispatch": [
          {
            "code": "fulfil:notify-customer",
            "connection": "fulfil-app",
            "payload": { "orderId": "${keys.order_id}", "status": "DELIVERED" }
          }
        ]
      }
    },
    {
      "eventType": "fulfil:orders:order:cancelled",
      "from": ["ANY_ACTIVE"],
      "whenMissing": "IGNORE_IF_MISSING",
      "correlate": [{ "key": "order_id", "path": "$.orderId" }],
      "mode": "FUNCTION",
      "allowedNextStates": ["compensating", "cancelled"],
      "emitsDispatchCodes": ["warehouse:cancel-pick"]
    }
  ],
  "barriers": [
    {
      "state": "awaiting_both",
      "requireAll": ["picked", "paid"],
      "to": "awaiting_delivery",
      "dispatch": []
    }
  ],
  "dispatchTargets": [
    { "code": "warehouse:pick-order", "connection": "warehouse-app", "pool": "default" },
    { "code": "warehouse:cancel-pick", "connection": "warehouse-app", "pool": "default" },
    { "code": "acme-int:request-qa", "function": "acme-int.qa-adapter", "path": "/qa/request", "connection": "acme-qa" },
    { "code": "shipping:create-label", "connection": "shipping-app", "pool": "default" },
    { "code": "fulfil:notify-customer", "connection": "fulfil-app", "pool": "default" }
  ]
}
```

### 4.1 Handling Real-World Distributed Systems Edge Cases

1. **Out-of-order events (`whenMissing`)**:
   - `START_IF_MISSING`: acquires a transaction-scoped advisory lock on `(client_id, manager_id, key_name, key_value)` so concurrent starting events can never create duplicate instances; creates the instance in `initialState` and runs the trigger handler in the same transaction.
   - `DEFER_IF_MISSING` (bounded by `deferMaxWait`, default `5m`, max `1h`): returns FlowCatalyst's native `Defer{Delay}` with exponential backoff (`2s → 5s → 15s → 30s → 60s`) until the starting event creates the instance. If `deferMaxWait` elapses, the delivery fails into the standard dispatch job failure/dead-letter pipeline for operator visibility. No custom staging queue table needed!
   - `IGNORE_IF_MISSING`: acknowledges (`200 OK`) as an intentional no-op and records a metric counter.
2. **Event arrives for an instance in an unhandled state**:
   - If the instance is already **terminal** (`COMPLETED`/`CANCELLED`/`FAILED`): acknowledged as late/ignored (recorded in metrics, never crashes).
   - If the instance is active in another state and no `ANY_ACTIVE` trigger matches: configurable per trigger (`IGNORE` default, `DEFER` for out-of-order steps, or `FAIL` for strict invariants).
3. **Dynamic multi-key correlation (`bindKeys`)**:
   - Trigger correlation evaluates `correlate[]` extractors in order until a non-empty value resolves an active `pm_correlations` row.
   - Any transition may return `bindKeys` (e.g., binding `shipment_ref` when `label:created` arrives) so later events that only know `shipment_ref` still find the exact same instance.
   - Uniqueness: `(client_id, manager_id, key_name, key_value)` is unique across active instances by default (deleted atomically when the instance reaches a terminal state).
4. **Strict event deduplication**:
   - Every incoming event carries its platform `eventId`. Before executing a transition, the coordinator checks `pm_seen_events (instance_id, event_id)`; duplicate deliveries return `200 OK` immediately with zero duplicate `DispatchJob`s.
5. **Join / scatter-gather barriers (`barriers`)**:
   - A state can declare `requireAll: ["picked", "paid"]`. Each arriving branch records its flag (either declaratively via `markFlag: "picked"` or via a Function `Decision` returning `setFlags: ["picked"]`). The moment the last flag lands, the coordinator atomically fires the barrier transition and its `dispatch[]` jobs!
6. **Durable state timeouts**:
   - Entering a state with `timeout: { after, to }` schedules a FlowCatalyst internal timer job (`scheduledFor = now + min(after, maxSleepHop)`) carrying `(instance_id, expected_state, expected_version)`.
   - If the instance already moved on when the timer fires, `expected_version` does not match and the timer is cleanly discarded.

---

## 5. Wire Contracts & JVM Function SDK

### 5.1 Function `describe` Extension (`internal/functions/abi/describe.go`)

Add an optional `processManagers` array to `abi.Describe` (`META-INF/flowcatalyst/function.json` for JVM jars):

```json
{
  "abi": 1,
  "jvm": { "entrypoint": "com.acme.fulfil.AcmeQaFulfilmentProcess" },
  "endpoints": [
    { "method": "POST", "path": "/pm/acme-qa-fulfilment", "auth": "webhook" }
  ],
  "processManagers": [
    {
      "endpointPath": "/pm/acme-qa-fulfilment",
      "graph": { "...": "same canonical Process Graph JSON from Section 4" },
      "mermaid": "stateDiagram-v2\n  ..."
    }
  ]
}
```

When a function version is **published**:
- `fc-server` strictly validates `processManagers[].graph`, verifies the generated Mermaid matches the graph (or regenerates it canonically), validates Scenario compatibility, and validates `dispatchTargets` (connections/pools/functions owned by the app).
When the version is **promoted to `live`**:
- `fc-server` atomically creates/updates the `pm_managers` & `pm_versions` rows, syncs the `msg_processes` Mermaid document (`source = CODE`), and reconciles the platform `Subscription`s for every trigger event type!
- Rolling `live` back to an older version atomically restores the prior version, subscriptions, and Mermaid doc (while in-flight instances continue on their pinned version).

### 5.2 Stateless `Decision` Wire Contract (JVM Function & Remote Service)

**Request (`POST {endpointPath}`, signed with FlowCatalyst HMAC webhook signature):**

```json
{
  "protocolVersion": 1,
  "processCode": "acme-int:fulfil:acme-qa-fulfilment",
  "processVersion": 2,
  "scenarioCode": "fulfil:orders:fulfilment-lifecycle",
  "instance": {
    "id": "pmi_0H8XYZ1234567",
    "clientId": "clt_0H8ACME000001",
    "clientCode": "acme",
    "isNew": false,
    "state": "awaiting_pick",
    "version": 3,
    "correlationId": "cor_0H8ORD0000999",
    "keys": { "order_id": "ORD-999" },
    "flags": ["picked"],
    "data": { "orderValueCents": 250000 },
    "createdAt": "2026-12-11T10:00:00Z"
  },
  "trigger": {
    "kind": "EVENT",
    "eventId": "evt_0H8EVT0000444",
    "eventType": "warehouse:picking:order:picked",
    "occurredAt": "2026-12-11T10:42:00Z",
    "data": { "orderId": "ORD-999", "pickedItems": 12 }
  }
}
```
*(For timeout triggers, `trigger.kind` is `"TIMEOUT"` with `trigger.timeoutLabel`.)*

**Response (`200 OK`):**

```json
{
  "outcome": "TRANSITION",
  "nextState": "qa_hold",
  "data": { "orderValueCents": 250000, "pickedAt": "2026-12-11T10:42:00Z" },
  "bindKeys": { "qa_ticket_id": "QA-ORD-999" },
  "setFlags": [],
  "attributes": { "qa_required": "true" },
  "dispatchJobs": [
    {
      "code": "acme-int:request-qa",
      "messageGroup": "ORD-999",
      "idempotencyKeySuffix": "qa-1",
      "scheduledFor": null,
      "payload": { "orderId": "ORD-999", "ticketId": "QA-ORD-999" }
    }
  ],
  "events": [],
  "timeout": { "after": "24h", "label": "QA SLA 24h" }
}
```

Other valid `outcome` values:
- `"NO_OP"` — mark event seen, leave state unchanged.
- `"DEFER"` (`"delaySeconds": 30`, `"reason": "..."`) — ask platform to redeliver later without marking seen.
- `"FAIL"` (`"errorCode": "..."`, `"message": "..."`) — transition instance to `FAILED` (non-retryable business failure).

`fc-server` strictly validates that `nextState` is in the trigger's `allowedNextStates` (or current state) and that every `dispatchJobs[].code` is declared in `emitsDispatchCodes` / `dispatchTargets`. Any violation fails loud and rolls back.

### 5.3 Java 25 JVM Function Authoring Experience

In `framework-flowcatalyst` (already on the ingestor runtime classpath as of `ingestor/v0.7.0`), a developer writes one clean, strongly-typed Java class:

```java
public final class AcmeQaFulfilmentProcess extends ProcessManagerFunction<OrderState> {

    public static final ProcessManagerSpec<OrderState> SPEC = ProcessManagerSpec
        .builder("acme-int:fulfil:acme-qa-fulfilment", OrderState.class)
        .name("Acme QA-Hold Fulfilment")
        .scenario("fulfil:orders:fulfilment-lifecycle")
        .clientScoped("acme")
        .initialState("awaiting_pick")
        .state("awaiting_pick", s -> s.stage("picking", "Picking").timeout(Duration.ofHours(4), "escalated"))
        .state("qa_hold", s -> s.stage("qa", "QA Inspection").timeout(Duration.ofHours(24), "escalated"))
        .state("awaiting_delivery", s -> s.stage("shipping", "Shipping"))
        .state("escalated", s -> s.stage("picking", "Escalated"))
        .terminal("completed", TerminalOutcome.COMPLETED, "delivered", "Delivered")
        .terminal("cancelled", TerminalOutcome.CANCELLED)
        .onEvent("fulfil:orders:order:released", OrderReleased.class)
            .startIfMissing()
            .correlate("order_id", OrderReleased::orderId)
            .transitionsTo("awaiting_pick", "qa_hold")
            .emits("warehouse:pick-order", "acme-int:request-qa")
            .handle((cx, inst, ev) -> {
                var next = new OrderState(ev.orderId(), ev.totalCents());
                return Decision.goTo("awaiting_pick", next)
                    .dispatch("warehouse:pick-order", new PickCmd(ev.orderId()), ev.orderId());
            })
        .onEvent("warehouse:picking:order:picked", OrderPicked.class)
            .from("awaiting_pick", "escalated")
            .deferIfMissing(Duration.ofMinutes(10))
            .correlate("order_id", OrderPicked::orderId)
            .transitionsTo("qa_hold", "awaiting_delivery")
            .emits("acme-int:request-qa", "shipping:create-label")
            .handle((cx, inst, ev) -> {
                if (inst.data().totalCents() >= 100_000) {
                    String ticket = "QA-" + ev.orderId();
                    return Decision.goTo("qa_hold", inst.data())
                        .bindKey("qa_ticket_id", ticket)
                        .dispatch("acme-int:request-qa", new QaReq(ev.orderId(), ticket), ev.orderId());
                }
                return Decision.goTo("awaiting_delivery", inst.data())
                    .dispatch("shipping:create-label", new LabelCmd(ev.orderId()), ev.orderId());
            })
        .onAnyActive("fulfil:orders:order:cancelled", OrderCancelled.class)
            .correlate("order_id", OrderCancelled::orderId)
            .transitionsTo("cancelled")
            .emits("warehouse:cancel-pick")
            .handle((cx, inst, ev) -> Decision.goTo("cancelled", inst.data())
                .dispatch("warehouse:cancel-pick", new CancelPick(ev.orderId()), ev.orderId()))
        .build();

    public AcmeQaFulfilmentProcess() { super(SPEC); }
}
```

A Maven build goal (or annotation processor) writes `SPEC.toDescribeEntry()` directly into `META-INF/flowcatalyst/function.json` alongside its deterministic Mermaid diagram — zero hand-written JSON!

---

## 6. PostgreSQL Data Model (Platform `flowcatalyst-go`)

### 6.1 Configuration & Catalog Tables (Unpartitioned)

1. **`pm_scenarios`**:
   - `id VARCHAR(17) PRIMARY KEY` (`pms_<TSID>`)
   - `code VARCHAR(255) NOT NULL UNIQUE` (`{app}:{subdomain}:{scenario}`)
   - `application_id VARCHAR(17) NOT NULL REFERENCES app_applications(id)`
   - `name VARCHAR(255) NOT NULL`, `description TEXT`
   - `input_event_types TEXT[] NOT NULL`, `allowed_dispatch_codes TEXT[] NOT NULL`
   - `default_manager_code VARCHAR(255)`
   - `source VARCHAR(20) NOT NULL` (`CODE` | `API` | `UI`)
   - `created_at`, `updated_at TIMESTAMPTZ NOT NULL`

2. **`pm_managers`**:
   - `id VARCHAR(17) PRIMARY KEY` (`pmm_<TSID>`)
   - `code VARCHAR(255) NOT NULL UNIQUE` (`{ownerApp}:{subdomain}:{name}`)
   - `application_id VARCHAR(17) NOT NULL REFERENCES app_applications(id)` (`APPLICATION` or `INTEGRATION`)
   - `scenario_code VARCHAR(255)` (nullable; indexed for candidate lookup)
   - `availability VARCHAR(20) NOT NULL` (`GLOBAL` | `CLIENT_SCOPED`)
   - `scoped_client_ids TEXT[] NOT NULL DEFAULT '{}'`
   - `executor_kind VARCHAR(20) NOT NULL` (`DECLARATIVE` | `FUNCTION` | `REMOTE_HTTP` | `SELF_HOSTED`)
   - `function_address VARCHAR(255)` (for `FUNCTION`), `endpoint_path VARCHAR(255)`, `connection_code VARCHAR(100)` (for `REMOTE_HTTP`)
   - `live_version INTEGER NOT NULL DEFAULT 1`
   - `status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'` (`ACTIVE` | `PAUSED` | `ARCHIVED`)
   - `name VARCHAR(255) NOT NULL`, `description TEXT`, `created_at`, `updated_at TIMESTAMPTZ NOT NULL`

3. **`pm_versions`**:
   - `id VARCHAR(17) PRIMARY KEY` (`pmv_<TSID>`)
   - `manager_id VARCHAR(17) NOT NULL REFERENCES pm_managers(id)`
   - `version INTEGER NOT NULL`, `UNIQUE (manager_id, version)`
   - `function_version INTEGER` (pinned function build number when `executor_kind = FUNCTION`)
   - `graph JSONB NOT NULL`, `mermaid TEXT NOT NULL`, `checksum VARCHAR(64) NOT NULL`
   - `created_at TIMESTAMPTZ NOT NULL`

4. **`pm_scenario_bindings`**:
   - `client_id VARCHAR(17) NOT NULL REFERENCES clt_clients(id)`
   - `scenario_id VARCHAR(17) NOT NULL REFERENCES pm_scenarios(id)`
   - `PRIMARY KEY (client_id, scenario_id)`
   - `manager_id VARCHAR(17) NOT NULL REFERENCES pm_managers(id)`
   - `bound_by TEXT`, `bound_at TIMESTAMPTZ NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`

### 6.2 Runtime Execution Tables

**Partitioned weekly by TSID (`pmi_`)** — managed by the platform's existing partition manager:

5. **`pm_instances`** (`PARTITION BY RANGE (id)`):
   - `id TEXT COLLATE "C" NOT NULL PRIMARY KEY` (`pmi_<TSID>`)
   - `client_id VARCHAR(17) NOT NULL`, `manager_id VARCHAR(17) NOT NULL`, `manager_version INTEGER NOT NULL`
   - `scenario_code VARCHAR(255)`
   - `status VARCHAR(16) NOT NULL CHECK (status IN ('ACTIVE','COMPLETED','CANCELLED','FAILED'))`
   - `current_state VARCHAR(63) NOT NULL`, `stage VARCHAR(63)`
   - `state_version INTEGER NOT NULL DEFAULT 1`, `transitions INTEGER NOT NULL DEFAULT 0`
   - `correlation_id TEXT NOT NULL`, `start_traceparent TEXT`
   - `flags TEXT[] NOT NULL DEFAULT '{}'` (for join barriers)
   - `data JSONB`, `attributes JSONB`
   - `wake_at TIMESTAMPTZ`, `deadline_at TIMESTAMPTZ`
   - `error_code VARCHAR(100)`, `error_message TEXT`
   - `purge_when_finished BOOLEAN NOT NULL DEFAULT FALSE`, `purged_at TIMESTAMPTZ`
   - `created_at`, `updated_at TIMESTAMPTZ NOT NULL`, `finished_at TIMESTAMPTZ`
   - Partial active index: `(client_id, manager_id, status) WHERE status = 'ACTIVE'` (fast draining counts & active queries).

6. **`pm_transitions`** (`PARTITION BY RANGE (instance_id)`):
   - `instance_id TEXT COLLATE "C" NOT NULL`, `seq INTEGER NOT NULL`, `PRIMARY KEY (instance_id, seq)`
   - `client_id VARCHAR(17) NOT NULL`
   - `trigger_kind VARCHAR(16) NOT NULL` (`EVENT` | `TIMEOUT` | `BARRIER` | `OPERATOR`)
   - `trigger_event_id VARCHAR(17)`, `trigger_event_type VARCHAR(255)`
   - `from_state VARCHAR(63)`, `to_state VARCHAR(63) NOT NULL`, `outcome VARCHAR(24) NOT NULL`
   - `issued_dispatch_job_ids TEXT[] NOT NULL DEFAULT '{}'`, `issued_event_ids TEXT[] NOT NULL DEFAULT '{}'`
   - `bound_keys JSONB`, `error_code VARCHAR(100)`, `error_message TEXT`, `actor_id TEXT`
   - `started_at`, `finished_at TIMESTAMPTZ NOT NULL`, `duration_ms BIGINT NOT NULL DEFAULT 0`

7. **`pm_seen_events`** (`PARTITION BY RANGE (instance_id)`):
   - `instance_id TEXT COLLATE "C" NOT NULL`, `event_id VARCHAR(17) NOT NULL`, `PRIMARY KEY (instance_id, event_id)`
   - `client_id VARCHAR(17) NOT NULL`, `seen_at TIMESTAMPTZ NOT NULL`

**Active-only unpartitioned table** (rows deleted atomically on terminal transition):

8. **`pm_correlations`**:
   - `client_id VARCHAR(17) NOT NULL`, `manager_id VARCHAR(17) NOT NULL`
   - `key_name VARCHAR(63) NOT NULL`, `key_value VARCHAR(255) NOT NULL`
   - `PRIMARY KEY (client_id, manager_id, key_name, key_value)`
   - `instance_id TEXT COLLATE "C" NOT NULL`, `created_at TIMESTAMPTZ NOT NULL`
   - Index `(instance_id)` for fast cleanup on terminal state & drawer key display.

*(For **Self-Hosted In-App** mode in `flowcatalyst-framework`, the exact same runtime table design lives under `fw_process_*` in the application's PostgreSQL.)*

---

## 7. Deterministic Mermaid Generation

Every Process Manager version deterministically generates a **Mermaid v12-safe** `stateDiagram-v2` (and syncs it to `msg_processes` with `diagram_type = "mermaid"`, `tags = ["process-manager", "scenario:<scenario>"]`):

- **Edge label format**: `<event_or_timeout> / dispatch <job1>, <job2>` (using Unicode ratio colon `∶` or clean prose inside transition labels where needed so Mermaid v12's state-diagram parser never trips on `:` or `->`).
- **States sorted deterministically** (initial first, then breadth-first reachable, terminal last) so diffs across deploys are clean and repeatable.
- **Global `ANY_ACTIVE` handlers** rendered cleanly via a note or grouped edge rather than drawing N spaghetti lines from every state.
- **Optional Platform Choreography View (`flowchart LR`)**: Because `fc-server` knows the owning app of every `EventType` and `Connection`/`DispatchTarget`, the Platform Console can also offer a toggle to view **System Flow** (`[Orders App] --order:released--> ((Acme QA Process)) --warehouse:pick-order--> [Warehouse App]`).

---

## 8. Security, Tenancy & Observability

1. **Tenant isolation:**
   - Every `pm_instances`, `pm_correlations`, `pm_transitions`, and `pm_seen_events` row carries `client_id`.
   - `CLIENT_SCOPED` Process Managers are invisible to and non-bindable by any other client.
   - Cross-system `INTEGRATION` Process Managers only execute for clients entitled to that `INTEGRATION` application (and only dispatch through connections/pools authorized for that app and client).
2. **Payload privacy & audited reveal:**
   - Default read APIs redact `instance.data` (returning keys/attributes/state/lineage only).
   - Full payload inspection requires an explicit elevated permission (`processes:payload:read`), writes an audit log entry, and responds with `Cache-Control: no-store` — identical to Durable Workflows.
3. **End-to-end tracing & lineage:**
   - Every emitted `DispatchJob` automatically receives:
     - `correlationId` = `instance.correlation_id`
     - `causationId` = `trigger.event_id`
     - `idempotencyKey` = `pm:{instance_id}:seq:{transition_seq}:{job_index}:{code}`
     - W3C `traceparent` linked to the triggering event's trace.
   - Platform emits lightweight lifecycle events (`platform:process:instance:started`, `platform:process:instance:ended`, `platform:process:instance:failed`) containing IDs, codes, state, and timestamps only (never payload data).

---

## 9. User Interfaces (Dedicated `Processes` Sections)

### 9.1 Platform Console (`flowcatalyst-go`)
- **Processes (`/ui/processes`)** — upgrades the existing catalog page with two clear tabs per Process (plus a top-level **Runs** view):
  1. **Definition**: Mermaid `stateDiagram-v2` + System Choreography toggle, linked `INTEGRATION` / `APPLICATION` owner, Scenario badge, Executor badge (`Declarative` / `JVM Function` / `Service`), Subscribed Events, Declared Dispatch Targets, Version history.
  2. **Runs**: Filterable by `INTEGRATION` App, Process, Scenario, Client, Status (`ACTIVE`, `COMPLETED`, `FAILED`, `CANCELLED`), and Correlation Key (`order_id=ORD-999`).
  3. **Run Slide-over Drawer**:
     - Live Mermaid diagram highlighting visited states, current state, and failed edge.
     - **Correlated Keys** chips (`order_id`, `shipment_ref`, `qa_ticket_id`).
     - **Transition Timeline** showing Trigger Event (clickable link straight to `/ui/events/{id}`) → State Change → Issued Dispatch Jobs (clickable links straight to `/ui/dispatch-jobs/{id}`).
     - Audited payload reveal + operator actions (**Retry Failed**, **Cancel Instance**, **Inject Test/Manual Event**).
- **Scenarios (`/ui/processes/scenarios`)**: Lists all application-declared Scenarios, their default flow, and a matrix of which clients have custom overrides (including active draining run counts).

### 9.2 Application Admin & Client Settings (`flowcatalyst-framework` + `acme/mono-repo`)
- **Dedicated `Processes` admin section (`libs/go/adminpages/processpages`)**: Completely separate from `Workflows`, supporting both `ScopeClient` and `ScopeAllClients` (`ANCHOR` operator view), using the Acme UI kit (`kit.GridPage`, `kit.EditDrawer`, `kit.StatusPill`, `kit.WorkflowProgress` / milestone stepper, Mermaid diagram).
- **Embeddable Scenario Flow Picker (`processpages.ScenarioSettings`)**: Drop-in page/section for application Client Settings (e.g., Fulfil, Haul, Tower) that lists the app's Scenarios, displays candidate flows (Default, Shared variants, `client_code` custom JVM Functions) with inline Mermaid previews, shows any draining counts, and saves the client's binding to the platform.

---

## 10. Phased Implementation Plan

### Phase 1 — Platform Core + Scenarios + JVM Function SDK (`flowcatalyst-go` & `ingestor` / `framework` Java)
1. Migration `191_process_managers.sql` (`pm_scenarios`, `pm_managers`, `pm_versions`, `pm_scenario_bindings`, partitioned `pm_instances`, `pm_transitions`, `pm_seen_events`, unpartitioned `pm_correlations`) + TSID prefixes (`pms`, `pmm`, `pmv`, `pmi`).
2. `internal/platform/processmanager` domain, graph validator, deterministic Mermaid generator, Scenario Router, Declarative evaluator, Decision HTTP/Function client, atomic transition + `DispatchJob` commit, and auto-sync of `Subscription`s + `msg_processes`.
3. `abi.Describe` extension (`processManagers`) + publish/promote integration in `internal/platform/function`.
4. Java 25 `ProcessManagerFunction` + `ProcessManagerSpec` builder + `FakeProcessManagerContext` test kit in `framework-flowcatalyst` / `ingestor`.
5. Platform Console UI: upgrade `/ui/processes` with **Runs** + drawer (linked to Events & Dispatch Jobs) and **Scenarios** client-override matrix.
6. End-to-end test: real JVM Function Process Manager + Declarative Process Manager competing on one Scenario with per-client override, out-of-order `Defer`, dynamic key binding, join barrier, timeout, and in-flight draining on switch.

### Phase 2 — Framework In-App Process Managers & Acme UI (`flowcatalyst-framework` + `acme/mono-repo`)
1. `go/process` (Go), Java `framework-data` (`ProcessManager`), and Rust `fw-process` for heavy/DB-coupled self-hosted in-app Process Managers + `flowcatalyst.ServeProcessManagers` + `Scenario` declaration sync + client-binding SDK methods.
2. Dedicated `processpages` admin UI + embeddable `ScenarioSettings` flow picker in `acme/mono-repo` (`libs/go/adminpages/processpages`).
3. Docs & marketing updates (`docs.flowcatalyst.tech`, `flowcatalyst.tech`), conformance vectors (shared Mermaid + graph validation vectors across Go/Java/Rust), and releases.

---

## Open Questions to Confirm Before Phase 1

1. **Manual / Non-Event Triggers:** Besides subscribed Events and state Timeouts, do you also want **Cron / Scheduled Triggers** (e.g., *"every morning at 06:00 start or poke a reconciliation process"*) and/or **HTTP/API Start Triggers** in Phase 1, or start with Events + Timeouts + Operator Inject/Retry?
2. **Client-Specific Custom Flows (`client_code`) Ownership:** Should a customer's custom JVM Function Process Manager live under a per-customer `INTEGRATION` application (e.g. `acme-integration`) with `clientScoped("acme")`, OR also allow a shared `INTEGRATION` app (e.g. `acme-client-flows`) to publish multiple client-scoped functions each tagged with its own `clientScoped("<clientCode>")`? *(The spec above supports both cleanly!)*
3. **Declarative Expression Syntax:** For declarative payload mappings and guards (`"${keys.order_id}"`, `"${event.totalCents >= 100000}"`), do you prefer keeping it intentionally minimal (JSONPath extraction + `${...}` template substitution + simple equality/comparison guards, pushing anything richer to a JVM Function) so we never accidentally build a messy scripting language?
