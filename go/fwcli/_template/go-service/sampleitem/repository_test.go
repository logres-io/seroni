package sampleitem_test

import (
	"testing"
	"time"

	"seroni.logres.io/go/id"
	"seroni.logres.io/go/usecase/usecasetest"

	"example.com/sample/service/sampleitem"
)

// The repository keeps the framework's repository contract: a client sees only its own rows, a
// stale version writes nothing, and what is read is what was written.
func TestTheRepositoryKeepsTheContract(t *testing.T) {
	r := startService(t, nil)
	ids := r.built.Ids
	at := start
	usecasetest.Repository(t, usecasetest.Harness[sampleitem.SampleItem, sampleitem.ID]{
		Repo: sampleitem.Repository{},
		DB:   r.built.DB,
		New: func() (sampleitem.SampleItem, sampleitem.ID) {
			at = at.Add(time.Second)
			s := sampleitem.NewSampleItem(id.New[sampleitem.Kind](ids), "Contract", at)
			return s, s.ID
		},
		Change: func(s sampleitem.SampleItem) sampleitem.SampleItem {
			return s.Close(s.ChangedAt.Add(time.Minute))
		},
		Equal: func(a, b sampleitem.SampleItem) bool {
			return a.ID == b.ID && a.Title == b.Title && a.Status == b.Status && a.Flagged == b.Flagged &&
				a.OpenedAt.Equal(b.OpenedAt) && a.ChangedAt.Equal(b.ChangedAt)
		},
	})
}
