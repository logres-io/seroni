package orders_test

import (
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
)

var seededType = event.MustType("orders:test:order:seeded")

type fwMeta struct {
	Meta event.Metadata `json:"-"`
}

func (m fwMeta) Metadata() event.Metadata { return m.Meta }

func newMeta(cx fw.Context, subject string) fwMeta {
	return fwMeta{Meta: event.NewFactory(fw.SystemClock(), ids).Metadata(cx, seededType, subject)}
}
