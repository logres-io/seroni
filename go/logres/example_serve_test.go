package logres_test

import (
	"fmt"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/process"
	"seroni.logres.io/go/workflow"
)

// ServeWorkflows is the receiving half of durable workflows: it points the engine at this service's
// "workflows" dispatch endpoint, registers its handler, and adds the workflow event type and each
// workflow's Mermaid diagram to what the sync sends. Call it after Build and the workflow engine's
// Build, and after every workflow is registered, before Routes.
func ExampleServeWorkflows() {
	wire := func(fc *logres.Platform, wf *workflow.Workflows) error {
		if err := logres.ServeWorkflows(fc, wf); err != nil {
			return fmt.Errorf("workflows: %w", err)
		}
		return nil
	}
	_ = wire
}

// ServeLongRuns is the receiving half of long-running operations: it registers the one handler of the
// "long-runs" dispatch endpoint and adds the run-ended event type to the sync. Call it after Build and
// longrun's Build, before Routes.
func ExampleServeLongRuns() {
	wire := func(fc *logres.Platform, runs *longrun.Runs) error {
		if err := logres.ServeLongRuns(fc, runs); err != nil {
			return fmt.Errorf("long runs: %w", err)
		}
		return nil
	}
	_ = wire
}

// ServeClientLifecycle connects the client lifecycle (a client's entitlement, offboarding and purge) to
// the platform's announcements. Call it after Build and the lifecycle's Build, before Routes.
func ExampleServeClientLifecycle() {
	wire := func(fc *logres.Platform, reg *clientlifecycle.Registry) error {
		if err := logres.ServeClientLifecycle(fc, reg); err != nil {
			return fmt.Errorf("client lifecycle: %w", err)
		}
		return nil
	}
	_ = wire
}

// DeclareProcessManagers adds every process manager's Mermaid diagram to the process definitions the
// sync sends to the platform's catalog.
func ExampleDeclareProcessManagers() {
	wire := func(fc *logres.Platform, reg *process.Registry) { logres.DeclareProcessManagers(fc, reg) }
	_ = wire
}
