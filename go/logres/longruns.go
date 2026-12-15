package logres

import (
	"context"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
)

// ServeLongRuns is the receiving half of long-running operations (long-running operations contract,
// section 6.1). It tells runs where the platform delivers the runs' dispatch jobs,
// {flowcatalyst.subscription-target-base-url}{flowcatalyst.receivers.path}/dispatch/long-runs, with
// the application's code on the platform as the first segment of every job's code, and registers
// the one handler of the named dispatch endpoint "long-runs" for the pattern
// {application}:long-run:*. The handler gives each delivery to [longrun.Runs.Deliver] with the
// delivery's Context (the application's service principal, acting for the run's client) and
// answers what it decides: [Ack], or [Defer] when another delivery holds the run. An error is a
// 503 and the platform delivers the job again.
//
// It also adds the event type {application}:long-run:run:ended ([longrun.EndedType]) to the
// definitions the sync sends, unless the application declared it itself: the module writes that
// event when a run ends, and an application subscribes to it like any other event type of its own.
//
// Call it in the build function, after [Build] and longrun's Build and before [Platform.Routes].
// With flowcatalyst.enabled true it needs flowcatalyst.subscription-target-base-url and the
// receivers (a *fw.StartupError otherwise), and it refuses a module built with
// longrun.WithLocalDelivery: a run has one deliverer. With the module disabled nothing delivers a
// dispatch job, so it registers nothing, logs a warning, and a run cannot be started (longrun.Start
// fails), unless the module delivers the jobs itself (longrun.WithLocalDelivery, APP_ENV local or
// test).
func ServeLongRuns(p *Platform, runs *longrun.Runs) error {
	if !p.client.Enabled() {
		if runs.DeliversLocally() {
			p.log.InfoContext(p.ctx, "flowcatalyst: the module is disabled; the dispatch jobs of long-running operations are delivered in this process (longrun.WithLocalDelivery)")
			return nil
		}
		p.log.WarnContext(p.ctx, "flowcatalyst: the module is disabled, so nothing delivers the dispatch jobs of long-running operations; a run cannot be started")
		return nil
	}
	if runs.DeliversLocally() {
		return &fw.StartupError{Problems: []fw.Problem{{
			Module: ModuleID, Key: "ServeLongRuns",
			Message: "the long-run module was built with longrun.WithLocalDelivery, which delivers the runs' dispatch jobs in this process; it cannot be used together with the platform's receiver: remove the option, or set flowcatalyst.enabled to false",
		}}}
	}
	var problems []fw.Problem
	if p.targetBase == "" {
		problems = append(problems, fw.Problem{
			Module: ModuleID, Key: p.s.targetBaseURL.Setting().Key(),
			Message: "required to run long-running operations: the platform delivers their dispatch jobs to this service's own receiver",
		})
	}
	if !p.s.rEnabled.Get(p.b) {
		problems = append(problems, fw.Problem{
			Module: ModuleID, Key: p.s.rEnabled.Setting().Key(),
			Message: "must be true to run long-running operations: their dispatch jobs are delivered to the receivers",
		})
	}
	if len(problems) > 0 {
		return &fw.StartupError{Problems: problems}
	}
	app := p.client.app.String()
	target, err := p.DispatchTarget(longrun.EndpointName)
	if err == nil {
		err = runs.DeliverTo(app, target)
	}
	if err != nil {
		return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: p.s.targetBaseURL.Setting().Key(), Message: err.Error()}}}
	}
	p.declareLongRunEnded(app)
	return OnDispatchNamed(p.recv, longrun.EndpointName, longrun.JobCodePattern(app),
		func(ctx context.Context, cx fw.Context, d Delivery[longrun.Delivery]) (DispatchResult, error) {
			out, err := runs.Deliver(ctx, cx, d.Data)
			if err != nil {
				return nil, err
			}
			if out.RetryIn > 0 {
				return Defer{Delay: out.RetryIn}, nil
			}
			return Ack{}, nil
		})
}

// declareLongRunEnded adds the event type of a run that ended to the catalog, so that the sync
// sends it with the application's own, unless the application declared the code itself.
func (p *Platform) declareLongRunEnded(app string) {
	code := longrun.EndedType(app)
	for _, e := range p.catalog.eventTypes {
		if e.Code == code {
			return
		}
	}
	p.catalog.eventTypes = append(p.catalog.eventTypes, EventType{
		Code: code, Name: "Long run ended",
		Description: "A long-running operation reached a terminal state: SUCCEEDED, FAILED or CANCELLED. The data names the run, its kind, its state, the error code of a failed run, who started it and the instants; never its parameters, checkpoint, result or error message.",
	})
}
