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
// Process catalog by logres.ServeWorkflows and highlighted live per run in adminui.
//
// Starting ([Start]), resuming ([Resume]) and cancelling ([Cancel]) are usecase plan steps that
// commit atomically with domain writes and outbox dispatch jobs. Workflow dispatch jobs omit
// messageGroup so delayed sleep/timeout timers never head-of-line block immediate resume jobs, and
// long sleeps chain through workflow.max-sleep-hop to stay within recent platform partitions.
package workflow
