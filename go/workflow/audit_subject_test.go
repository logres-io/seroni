package workflow_test

import (
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/workflow"
)

// A use case's Start and Cancel steps are module statements, never the subject of the use case's
// audit row (write-path contract section 7; workflows contract section 4, item 9). A use case with
// no aggregate of its own is audited as its event's subject.
func TestAWorkflowStepIsNeverTheSubjectOfTheUseCasesAuditRow(t *testing.T) {
	t.Parallel()
	def := ledgerKinds["p-tx"](&ledgerKeys{})
	rig := newRig(t, rigOptions{pushes: true, register: def.register})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))

	started, err := def.start(rig.wf, cx)
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, "ord_1", started.Step()); err != nil {
		t.Fatalf("start: %v", err)
	}
	cancel, err := workflow.Cancel(rig.wf, cx, started.ID(), "no longer needed")
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, "ord_1", cancel); err != nil {
		t.Fatalf("cancel: %v", err)
	}

	rows, err := rig.db.Pool().Query(t.Context(), `SELECT (payload::jsonb->>'entityType') || '/' || (payload::jsonb->>'entityId')
		FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload::jsonb->>'operation' = 'test-workflow-step' ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		got = append(got, s)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	// the event's subject is orders.wf.ord_1: both rows name it, neither names the run
	if len(got) != 2 || got[0] != "wf/ord_1" || got[1] != "wf/ord_1" {
		t.Fatalf("audit subjects %v, want the event's subject wf/ord_1 twice", got)
	}
}
