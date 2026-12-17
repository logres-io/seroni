package workflow_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/workflow"
)

// Refund workflow: the input a caller starts it with, the durable data it keeps between states, and
// its output.
type (
	RefundRequest struct {
		OrderID string `json:"orderId"`
		Cents   int64  `json:"cents"`
	}
	RefundData struct {
		OrderID  string `json:"orderId"`
		Cents    int64  `json:"cents"`
		Approver string `json:"approver,omitempty"`
	}
	RefundOutput struct {
		Refunded bool `json:"refunded"`
	}
	Decision struct {
		Approved bool   `json:"approved"`
		By       string `json:"by"`
	}
)

var (
	refundKind = workflow.NewKind[RefundRequest, RefundData, RefundOutput]("refund",
		workflow.Description("Approve and pay a refund"),
		workflow.Version(1),
		workflow.InitialState("request"),
		workflow.MaxActivePerClient(500),
		workflow.MaxTransitions(64),
		workflow.DefaultTimeout(14*24*time.Hour),
		workflow.Stages(workflow.NewStage("approval", "Approval"), workflow.NewStage("payment", "Payment")),
	)
	decisionToken = workflow.NewToken[Decision]("refund-decision")
)

// refundSpec declares the state machine: each state runs once per transition and returns where to go
// next. TxState does database work in the transition's transaction, WaitState suspends until a
// signal (or a timeout), ExternalState calls a third party outside any transaction, with retries.
func refundSpec() *workflow.Spec[RefundRequest, RefundData, RefundOutput] {
	return workflow.Define(refundKind, func(in RefundRequest) RefundData {
		return RefundData{OrderID: in.OrderID, Cents: in.Cents}
	}).
		TxState("request", func(s *workflow.TxContext[RefundData]) (workflow.Transition[RefundData], error) {
			return workflow.Goto("await-approval", s.Data).WithAttr("order", s.Data.OrderID), nil
		}, workflow.Label("Request recorded"), workflow.StageOf("approval"), workflow.TransitionsTo("await-approval")).
		WaitState("await-approval", func(m workflow.RunMeta, d RefundData) workflow.WaitSpec[RefundData] {
			w := workflow.NewWait[RefundData]()
			w = workflow.OnSignal(w, decisionToken.For(d.OrderID), func(s *workflow.SignalContext[RefundData], dec Decision) (workflow.Transition[RefundData], error) {
				d := s.Data
				d.Approver = dec.By
				if !dec.Approved {
					return workflow.Fail("DECLINED", "the refund was declined", d), nil
				}
				return workflow.Goto("pay", d), nil
			}, workflow.WaitMeta{AssigneeRole: "acme:finance:approver", Label: "Approve refund"})
			return w.WithTimeout(7*24*time.Hour, "expired")
		}, workflow.StageOf("approval"), workflow.TransitionsTo("pay"), workflow.TimeoutTo("expired")).
		ExternalState("pay", func(s *workflow.ExternalContext[RefundData]) (workflow.Transition[RefundData], error) {
			// s.IdempotencyKey() is stable across retries: pass it to the payment API
			_ = s.IdempotencyKey()
			return workflow.Complete(RefundOutput{Refunded: true}, s.Data), nil
		}, workflow.StageOf("payment"), workflow.Retries(5, 10*time.Second, time.Minute), workflow.StepTimeout(20*time.Second),
			workflow.TransitionsTo("done")).
		TxState("expired", func(s *workflow.TxContext[RefundData]) (workflow.Transition[RefundData], error) {
			return workflow.Fail("EXPIRED", "no decision was made in time", s.Data), nil
		}, workflow.Terminal()).
		TxState("done", func(s *workflow.TxContext[RefundData]) (workflow.Transition[RefundData], error) {
			return workflow.Complete(RefundOutput{Refunded: true}, s.Data), nil
		}, workflow.Terminal())
}

// NewKind declares a workflow type once, with its input, durable data and output types; Define turns
// the kind into a state machine. Validate lists the problems of the graph (unreachable states,
// undeclared targets, no way to finish) and Mermaid draws it, which is what the platform's process
// catalog shows.
func ExampleDefine() {
	spec := refundSpec()
	fmt.Println(refundKind.Name(), "problems:", spec.Validate())
	fmt.Println(spec.Mermaid() != "")
	// Output:
	// refund problems: []
	// true
}

// Spec.Validate returns one line per problem in the state graph, so a mistake shows up in a test, not
// at the first run. Here "start" jumps to a state nobody declared.
func ExampleSpec_Validate() {
	k := workflow.NewKind[RefundRequest, RefundData, RefundOutput]("broken", workflow.InitialState("start"))
	spec := workflow.Define(k, func(in RefundRequest) RefundData { return RefundData{OrderID: in.OrderID} }).
		TxState("start", func(s *workflow.TxContext[RefundData]) (workflow.Transition[RefundData], error) {
			return workflow.Goto("nowhere", s.Data), nil
		}, workflow.TransitionsTo("nowhere"))
	fmt.Println(len(spec.Validate()) > 0)
	// Output: true
}

// Token.For binds a typed signal channel to a business key. The wait state subscribes to it, and the
// code that learns the answer (a webhook, an approval page) resumes the run with the same token.
func ExampleToken_For() {
	ref := decisionToken.For("order-77")
	fmt.Println(ref.Raw())
	fmt.Println(workflow.RawToken[Decision]("refund-decision:order-77").Raw())
	// Output:
	// refund-decision:order-77
	// refund-decision:order-77
}

// Transitions say what happens after a state: Goto continues at once, Sleep and SleepUntil suspend
// the run, Complete finishes it with an output, Fail ends it with a stable code and a message safe to
// show. WithAttr stores a searchable attribute with the transition; RetryAfter and Fatal, returned as
// errors, steer an ExternalState's retries.
func ExampleGoto() {
	step := func(s *workflow.ExternalContext[RefundData], tooBusy bool) (workflow.Transition[RefundData], error) {
		switch {
		case tooBusy:
			return workflow.Transition[RefundData]{}, workflow.RetryAfter(30*time.Second, fmt.Errorf("payment API busy"))
		case s.Data.Cents <= 0:
			return workflow.Transition[RefundData]{}, workflow.Fatal("BAD_AMOUNT", fmt.Errorf("nothing to refund"))
		case s.Data.Cents > 100_000:
			return workflow.Sleep(24*time.Hour, "review", s.Data), nil
		}
		return workflow.Goto("done", s.Data).WithAttr("paid", "true"), nil
	}
	_ = step
	_ = workflow.SleepUntil[RefundData]
	_ = workflow.Complete[RefundData]
	_ = workflow.Fail[RefundData]
}

// Declare claims the workflow settings and migrations (call it in main), and Build creates the engine
// after the database is migrated and the partition manager is built. Tables lists the four
// partitioned tables the partition manager must manage.
func ExampleDeclared_Build() {
	build := func(ctx context.Context, b *fw.Boot, d *workflow.Declared, db *database.DB, parts *partitions.Partitions, all *locks.Locks) (*workflow.Workflows, error) {
		wf, err := d.Build(ctx, b, db, parts, workflow.WithLocks(all))
		if err != nil {
			return nil, err
		}
		if err := workflow.Register(wf, refundSpec()); err != nil {
			return nil, err
		}
		return wf, nil
	}
	_ = build
}

// Declare declares the module in main; Tables and WithTables hand the partitioned tables to the
// partition manager, which Build checks.
func ExampleDeclare() {
	app := fw.New("orders")
	d := workflow.Declare(app, workflow.WebhookPrefix("/hooks/workflow"))
	_ = d
	tables := workflow.Tables(partitions.Retention{})
	fmt.Println(len(tables))
	// Output: 4
}

// Register validates a workflow's state graph and adds it to the engine, returning a start-up error
// that lists every problem. Register every workflow before the engine serves deliveries.
func ExampleRegister() {
	register := func(wf *workflow.Workflows) error {
		return workflow.Register(wf, refundSpec())
	}
	_ = register
}

// WithWebhooks enables signed callback URLs that an outside system can POST to in order to signal a
// waiting run, behind the rate limit you provide; WebhookURL mints one. WithLocalDelivery runs
// delivery in process, in local and test environments only.
func ExampleWithWebhooks() {
	opts := func(limit httpfw.Middleware) []workflow.BuildOption {
		return []workflow.BuildOption{workflow.WithWebhooks(limit)}
	}
	mint := func(wf *workflow.Workflows, cx fw.Context) (string, error) {
		u, err := wf.WebhookURL(cx, decisionToken.For("order-77").Raw(), 48*time.Hour)
		return u.URL(), err
	}
	_, _ = opts, mint
}

// Workflows.View reads a run for the caller's client; List pages through runs; PendingWaits lists the
// runs waiting on a person, for an approvals inbox.
func ExampleWorkflows_View() {
	show := func(ctx context.Context, wf *workflow.Workflows, cx fw.Context, runID string) error {
		run, found, err := wf.View(ctx, cx, runID)
		if err != nil || !found {
			return err
		}
		fmt.Println(run.State)
		waits, err := wf.PendingWaits(ctx, cx, workflow.PendingWaitsFilter{})
		fmt.Println(len(waits))
		return err
	}
	_ = show
}

// Workflows.RegisterClientLifecycle makes the workflow engine take part in client offboarding: it
// purges a leaving client's runs.
func ExampleWorkflows_RegisterClientLifecycle() {
	wire := func(wf *workflow.Workflows, reg *clientlifecycle.Registry) error {
		return wf.RegisterClientLifecycle(reg)
	}
	_ = wire
}

// EndedType, JobCodePattern, ProcessCode and TopicPattern name the event type, dispatch job codes,
// process-catalog code and push topic that a workflow application uses.
func ExampleEndedType() {
	fmt.Println(workflow.EndedType("acme"))
	fmt.Println(workflow.JobCodePattern("acme"))
	fmt.Println(workflow.ProcessCode("acme", "refund"))
	fmt.Println(workflow.TopicPattern("acme"))
	// Output:
	// acme:workflow:run:ended
	// acme:workflow:*
	// acme:workflow:refund
	// acme:workflow:{run}
}
