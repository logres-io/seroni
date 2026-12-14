package workflow

import "time"

type TxContext[D any] struct{}

func (*TxContext[D]) Now() time.Time { return time.Time{} }

type Transition[D any] struct{}

func Complete[D any](any, D) Transition[D] { return Transition[D]{} }
