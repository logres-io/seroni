package logres

import (
	"context"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/workflow"
)

// ServeWorkflows is the receiving half of durable workflows (docs/contracts/workflows.md sections 1,
// 5 and 7). It configures wf's dispatch target to the named dispatch endpoint "workflows"
// (POST {receivers.path}/dispatch/workflows), registers the handler for {application}:workflow:*,
// contributes {application}:workflow:run:ended to the synced event types, and registers every
// workflow's generated Mermaid stateDiagram-v2 as a synced Process definition
// ({application}:workflow:{kind}) unless declared by the application itself.
//
// Call it in the build function after [Build], workflow.Declared.Build, and all workflow.Register
// calls, before [Platform.Routes]. Refuses a module built with workflow.WithLocalDelivery when the
// platform module is enabled.
func ServeWorkflows(p *Platform, wf *workflow.Workflows) error {
	if !p.client.Enabled() {
		if wf.DeliversLocally() {
			p.log.InfoContext(p.ctx, "flowcatalyst: the module is disabled; workflow dispatch jobs are delivered in this process (workflow.WithLocalDelivery)")
			return nil
		}
		p.log.WarnContext(p.ctx, "flowcatalyst: the module is disabled, so nothing delivers workflow dispatch jobs; a workflow cannot be started")
		return nil
	}
	if wf.DeliversLocally() {
		return &fw.StartupError{Problems: []fw.Problem{{
			Module: ModuleID, Key: "ServeWorkflows",
			Message: "the workflow module was built with workflow.WithLocalDelivery, which delivers workflow dispatch jobs in this process; it cannot be used together with the platform's receiver: remove the option, or set flowcatalyst.enabled to false",
		}}}
	}
	var problems []fw.Problem
	if p.targetBase == "" {
		problems = append(problems, fw.Problem{
			Module: ModuleID, Key: p.s.targetBaseURL.Setting().Key(),
			Message: "required to run durable workflows: the platform delivers their dispatch jobs to this service's own receiver",
		})
	}
	if !p.s.rEnabled.Get(p.b) {
		problems = append(problems, fw.Problem{
			Module: ModuleID, Key: p.s.rEnabled.Setting().Key(),
			Message: "must be true to run durable workflows: their dispatch jobs are delivered to the receivers",
		})
	}
	if len(problems) > 0 {
		return &fw.StartupError{Problems: problems}
	}
	app := p.client.app.String()
	target, err := p.DispatchTarget(workflow.EndpointName)
	if err == nil {
		err = wf.DeliverTo(app, target)
	}
	if err != nil {
		return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: p.s.targetBaseURL.Setting().Key(), Message: err.Error()}}}
	}
	p.declareWorkflowEnded(app)
	p.declareWorkflowProcesses(app, wf)
	return OnDispatchNamed(p.recv, workflow.EndpointName, workflow.JobCodePattern(app),
		func(ctx context.Context, cx fw.Context, d Delivery[workflow.Delivery]) (DispatchResult, error) {
			out, err := wf.Deliver(ctx, cx, d.Data)
			if err != nil {
				return nil, err
			}
			if out.RetryIn > 0 {
				return Defer{Delay: out.RetryIn}, nil
			}
			return Ack{}, nil
		})
}

func (p *Platform) declareWorkflowEnded(app string) {
	code := workflow.EndedType(app)
	for _, e := range p.catalog.eventTypes {
		if e.Code == code {
			return
		}
	}
	p.catalog.eventTypes = append(p.catalog.eventTypes, EventType{
		Code: code, Name: "Workflow run ended",
		Description: "A durable workflow reached a terminal state (COMPLETED, FAILED, or CANCELLED). Carries ids, workflow kind, version, state, current state, error code and timestamps; never payloads or customer error messages.",
	})
}

func (p *Platform) declareWorkflowProcesses(app string, wf *workflow.Workflows) {
	for _, def := range wf.Definitions() {
		code := workflow.ProcessCode(app, def.Name)
		exists := false
		for _, existing := range p.catalog.processes {
			if existing.Code == code {
				exists = true
				break
			}
		}
		if exists {
			continue
		}
		desc := def.Description
		if desc == "" {
			desc = "Durable workflow state machine generated from code."
		}
		p.catalog.processes = append(p.catalog.processes, Process{
			Code:        code,
			Name:        def.Name,
			Description: desc,
			Body:        def.Mermaid,
			DiagramType: "mermaid",
			Tags:        []string{"workflow"},
		})
	}
}
