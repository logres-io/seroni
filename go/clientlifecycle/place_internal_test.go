package clientlifecycle

import (
	"encoding/json/jsontext"
	"testing"
)

// A run that a new version takes over in the middle goes on by name: other hooks before the one
// under way, or fewer, leave none out and repeat none.
func TestATransitionTakesUpByName(t *testing.T) {
	cp := transitionCheckpoint{}
	keys := []string{"on-purge a", "on-purge b", "on-purge c"}
	if cp.takeUp(keys) != 0 {
		t.Fatal("not the first")
	}
	cp.finished(HookCount{Name: "a", Point: "on-purge", Count: 1})
	if cp.takeUp(keys) != 1 {
		t.Fatal("not the second")
	}
	cp.Inner, cp.Counted, cp.After = jsontext.Value(`7`), 5, "x"

	same := cp
	if same.takeUp(keys) != 1 || string(same.Inner) != "7" || same.Counted != 5 || same.After != "x" {
		t.Fatalf("the unit under way lost its place: %+v", same)
	}
	fewer := cp
	if fewer.takeUp([]string{"on-purge b", "on-purge c"}) != 0 || string(fewer.Inner) != "7" {
		t.Fatalf("without a hook that was done: %+v", fewer)
	}
	more := cp
	if more.takeUp([]string{"on-purge new", "on-purge a", "on-purge b", "on-purge c"}) != 0 || more.Inner != nil || more.Counted != 0 || more.After != "" {
		t.Fatalf("the new hook has another's place: %+v", more)
	}
	cp.finished(HookCount{Name: "b", Point: "on-purge"})
	if cp.Unit != 2 || cp.Inner != nil || cp.takeUp([]string{"on-purge b", "on-purge a"}) != 2 {
		t.Fatalf("not at the end: %+v", cp)
	}

	old := transitionCheckpoint{Unit: 1, Inner: jsontext.Value(`3`), Hooks: []HookCount{{Name: "b", Point: "on-purge"}}}
	if old.takeUp(keys) != 0 || len(old.Done) != 1 {
		t.Fatalf("a checkpoint with an index only: %+v", old)
	}
	old = transitionCheckpoint{Unit: 1, Inner: jsontext.Value(`3`), Hooks: []HookCount{{Name: "a", Point: "on-purge"}}}
	if old.takeUp(keys) != 1 || string(old.Inner) != "3" {
		t.Fatalf("a checkpoint with an index only: %+v", old)
	}
}

func TestAnExportTakesUpByName(t *testing.T) {
	cp := exportCheckpoint{Done: []string{"a"}, Hook: 1, At: "b", Inner: jsontext.Value(`7`)}
	same := cp
	if same.takeUp([]string{"a", "b"}) != 1 || string(same.Inner) != "7" {
		t.Fatalf("the hook under way lost its place: %+v", same)
	}
	if more := cp; more.takeUp([]string{"new", "a", "b"}) != 0 || more.Inner != nil {
		t.Fatalf("the new hook has another's place: %+v", more)
	}
	if old := (exportCheckpoint{Hook: 1, Inner: jsontext.Value(`3`)}); old.takeUp([]string{"a", "b"}) != 1 || string(old.Inner) != "3" {
		t.Fatalf("a checkpoint with an index only: %+v", old)
	}
	if old := (exportCheckpoint{Hook: 3}); old.takeUp([]string{"a"}) != 1 {
		t.Fatalf("an index past the end: %+v", old)
	}
}
