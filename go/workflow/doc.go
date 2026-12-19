// Package workflow implements durable, multi-day explicit state-machine workflows
// (docs/contracts/workflows.md) over PostgreSQL and FlowCatalyst dispatch jobs.
//
// A workflow is declared once in code as a finite graph of named states ([TxState], [ExternalState],
// [WaitState]) with typed input, durable state data and output. Every state executes once per
// transition and returns an explicit [Transition] ([Goto], [Sleep], [SleepUntil], [Complete],
// [Fail]); there is no replay from the top.
//
// Start-up validates the entire state graph (reachability, declared targets, terminal paths) and
// generates a deterministic Mermaid stateDiagram-v2 ([Spec.Mermaid]) synced to the platform's
// Process catalog by flowcatalyst.ServeWorkflows and highlighted live per run in adminui.
//
// A wait token belongs to its wait: the run owns it while it waits on it (from the start, for a
// token it [Claim]ed), and when the wait ends, by a signal or its timeout, the token is released and
// any other signal already stored for it is discarded, so a stale or repeated decision never
// answers a later wait. A wait declared with [WaitSpec.KeepTokens] keeps its tokens, and the
// signals stored for them, until the run ends: for a loop where the same question comes back. The
// run's end releases every token.
//
// Starting ([Start]), resuming ([Resume]) and cancelling ([Cancel]) are usecase plan steps that
// commit atomically with domain writes and outbox dispatch jobs. Workflow dispatch jobs omit
// messageGroup so delayed sleep/timeout timers never head-of-line block immediate resume jobs, and
// long sleeps chain through workflow.max-sleep-hop to stay within recent platform partitions.
package workflow
