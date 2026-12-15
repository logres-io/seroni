package a

import (
	"math/rand/v2"
	"time"

	"seroni.logres.io/go/workflow"
)

func goodHandler(s *workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
	_ = s.Now()
	return workflow.Complete(struct{}{}, struct{}{}), nil
}

func badHandler(s *workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
	_ = time.Now()    // want "workflow state handler must not call time.Now"
	_ = rand.IntN(10) // want "workflow state handler must not call math/rand/v2.IntN"
	return workflow.Complete(struct{}{}, struct{}{}), nil
}

func normalFunction() {
	_ = time.Now()
	_ = rand.IntN(10)
}
